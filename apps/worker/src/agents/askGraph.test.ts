import { INTERRUPT, MemorySaver } from "@langchain/langgraph";
import { sql } from "drizzle-orm";
import type { RunnableConfig } from "@langchain/core/runnables";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OWNER_ID, QUEUES, findBoundaries, snapRange, type AskToolCallRecord, type ToolApprovalPayload, type ToolApprovalResolution, type Word } from "@digestor/core";
import {
  addAskMessage, completeAnalysisVersion, createClip, createTrack, createDb, createSession, claimMomentCheck, deleteClip, getAskMessage, getClip, updateClip, listAskMessages, listClips, listPersonalMoments,
  listSelections, listTracks, resolveToolApproval, saveMoments, saveTopics, saveTranscript, startAnalysisVersion, updateSession, type Db,
} from "@digestor/core/server";
import { handleAskResume } from "../jobs.js";
import { FakeLLM, type GenerateArgs, type StructuredLLM } from "../llm/structured.js";
import { FakeToolLLM, type ToolCallRequest, type ToolMessage, type ToolStepCall } from "../llm/tools.js";
import type { SearchHit } from "../search/index.js";
import { ASK_CANT_CONTINUE, ASK_FAILED, DECLINED, MAX_ASK_STEPS, MUTATING_TOOLS, NOT_IN_DATA, loadAskRun, resumeAsk, runAsk, runTool, staleText, type AskDeps } from "./ask.js";
import { COULDNT_CONFIRM, VERIFY_RETRIES } from "./verify.js";

/** 20 minutes of speech: 500 ms per word, sentences of 5 words (2.5 s), speaker A then B every other minute. */
const DURATION_MS = 20 * 60_000;
const words: Word[] = Array.from({ length: DURATION_MS / 500 }, (_, i) => ({
  text: i % 5 === 4 ? `word${i}.` : `word${i}`,
  startMs: i * 500,
  endMs: i * 500 + 400,
  confidence: 0.9,
  speaker: Math.floor(i / 120) % 2 === 0 ? "A" : "B",
}));
const snapped = (startMs: number, endMs: number) => snapRange(findBoundaries(words, DURATION_MS), { startMs, endMs });

let db: Db;
let close: () => Promise<void>;
beforeAll(() => {
  ({ db, close } = createDb(process.env.TEST_DATABASE_URL!));
});
afterAll(() => close());

async function seed() {
  const s = await createSession(db, { ownerId: "owner", title: "Interview", source: "upload" });
  await updateSession(db, s.id, { language: "en", durationMs: DURATION_MS, stage: "ready" });
  await saveTranscript(db, s.id, { language: "en", languageConfidence: 1, durationMs: DURATION_MS, words });
  const v = await startAnalysisVersion(db, s.id, { profile: "interview", reason: "initial", models: {}, promptVersions: {} });
  const [topic] = await saveTopics(db, v.id, [{ idx: 0, startMs: 0, endMs: DURATION_MS, title: "Housing", summary: "Rents." }]);
  const moments = await saveMoments(
    db,
    v.id,
    Array.from({ length: 5 }, (_, i) => ({
      topicId: topic!.id,
      granularity: "passage" as const,
      startMs: i * 60_000,
      endMs: i * 60_000 + 30_000,
      title: `Moment ${i}`,
      why: "Why: a claim.",
      relevance: 50 + i,
      speakers: ["A"],
      evidence: [],
      origin: "ai" as const,
      highlights: [],
    })),
  );
  await completeAnalysisVersion(db, v.id);
  return { s, analysisId: v.id, momentIds: moments.map((m) => m.id) };
}

async function ask(sessionId: string, question: string) {
  await addAskMessage(db, { sessionId, ownerId: OWNER_ID, role: "user", text: question });
  return addAskMessage(db, { sessionId, ownerId: OWNER_ID, role: "assistant", text: "", status: "pending" });
}

const call = (name: string, args: unknown, id = `${name}-${Math.random().toString(36).slice(2, 8)}`): ToolCallRequest => ({ id, name, args });
const toolStep = (...toolCalls: ToolCallRequest[]) => ({ text: "", toolCalls });
const answer = (text: string) => ({ text, toolCalls: [] });
const toolResults = (c: ToolStepCall): string[] => {
  const out: string[] = [];
  for (let i = c.messages.length - 1; i >= 0 && c.messages[i]!.role === "tool"; i--) {
    out.unshift((c.messages[i] as Extract<ToolMessage, { role: "tool" }>).content);
  }
  return out;
};

/**
 * A MemorySaver that can lose the interrupt (as a crash between storing the card and writing the checkpoint would)
 * and fail its reads (a database error before the resume claims the answer).
 */
class FlakySaver extends MemorySaver {
  dropInterrupts = false;
  failReads = false;
  override async putWrites(config: RunnableConfig, writes: [string, unknown][], taskId: string): Promise<void> {
    return super.putWrites(config, this.dropInterrupts ? writes.filter(([channel]) => channel !== INTERRUPT) : writes, taskId);
  }
  override async getTuple(config: RunnableConfig) {
    if (this.failReads) throw new Error("connection reset");
    return super.getTuple(config);
  }
}

const noSearch = async (): Promise<SearchHit[]> => [];
/** A judge that gives every claim of the call the same verdict. */
const judgeSaying = (verdict: string): StructuredLLM => ({
  generate: async <T>(a: GenerateArgs<T>) =>
    a.schema.parse({ verdicts: [...a.user.matchAll(/^Claim (\d+):/gm)].map((m) => ({ claim: Number(m[1]), reason: "r", verdict })) }),
});
const depsFor = (llm: FakeToolLLM, checkpointer = new MemorySaver(), search: AskDeps["search"] = noSearch, judge: StructuredLLM = judgeSaying("supported")) => ({
  db,
  llm,
  search,
  checkpointer,
  judge,
});
const threadOf = (saver: MemorySaver, messageId: string) => saver.getTuple({ configurable: { thread_id: messageId } });

async function approvals(sessionId: string, messageId: string) {
  return (await listAskMessages(db, OWNER_ID, sessionId)).find((m) => m.id === messageId)!.actions.filter((a) => a.kind === "tool_approval");
}

/** Decides the answer's pending approval and resumes it, as the web route and the `ask.resume` job do. */
async function decide(deps: ReturnType<typeof depsFor>, sessionId: string, messageId: string, resolution: ToolApprovalResolution) {
  const pending = (await approvals(sessionId, messageId)).find((a) => a.status === "pending");
  if (!pending) throw new Error("no pending approval");
  expect(await resolveToolApproval(db, pending.id, resolution)).toBe(true);
  await resumeAsk(deps, pending.id);
  return pending;
}

describe("Ask graph", () => {
  it("MUTATING_TOOLS are the tools that change clips or selections", () => {
    expect([...MUTATING_TOOLS].sort()).toEqual(["make_clip_package", "propose_clip", "replace_clip", "set_selection", "trim_clip", "update_clip"]);
  });

  it("a read-only turn answers without a pause, with the same tool records as before plus the verify chip", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "What about rents?");
    const hit: SearchHit = { startMs: 60_000, endMs: 70_000, speakers: ["A"], text: "Rents rose.", score: 0.9 };
    const llm = new FakeToolLLM([toolStep(call("search_transcript", { query: "rents" })), answer("Rents rose [00:01:00].")]);
    const deps = depsFor(llm, new MemorySaver(), async () => [hit]);
    await runAsk(deps, msg.id);
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: "Rents rose [00:01:00]." });
    expect(done.toolCalls).toEqual([
      { name: "search_transcript", args: { query: "rents" }, result: expect.stringContaining("Rents rose."), ok: true },
      { name: "verify_answer", args: { rounds: 0, checked: 1, unsupported: 0, unchecked: 0, judgeFailed: false }, result: "All checked", ok: true },
    ]);
    expect(await approvals(s.id, msg.id)).toEqual([]);
    expect(await threadOf(deps.checkpointer, msg.id)).toBeUndefined(); // done: thread deleted
  });

  it("a turn calling propose_clip pauses: waiting, one pending tool_approval with the snapped change, no clip", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip the rent part.");
    const c = call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "Rent caps" }, "call-1");
    const llm = new FakeToolLLM([toolStep(c, call("list_topics", {}, "call-2")), answer("Made it [00:01:00].")]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting");
    const [action, ...more] = await approvals(s.id, msg.id);
    expect(more).toEqual([]);
    const range = snapped(61_000, 91_000);
    const fmt = (ms: number) => new Date(ms).toISOString().slice(11, 19);
    expect(action).toMatchObject({ status: "pending", resolution: null });
    expect(action!.payload).toEqual({
      step: 1,
      calls: [{ id: "call-1", name: "propose_clip", args: c.args, summary: `Make a clip ${fmt(range.startMs)}–${fmt(range.endMs)} 'Rent caps'`, range }],
    } satisfies ToolApprovalPayload);
    expect(await listClips(db, OWNER_ID, s.id)).toEqual([]);
    expect(llm.calls).toHaveLength(1); // the read-only call of the same turn waits too
    expect(await threadOf(deps.checkpointer, msg.id)).toBeDefined();
  });

  it("approve creates the clip, the answer finishes done and the thread is deleted", async () => {
    const { s, analysisId } = await seed();
    const msg = await ask(s.id, "Clip the rent part.");
    const llm = new FakeToolLLM([
      toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "Rent caps" }), call("list_topics", {})),
      answer("Made it [00:01:00]."),
    ]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    const action = await decide(deps, s.id, msg.id, { decision: "approve" });

    const [clip] = await listClips(db, OWNER_ID, s.id);
    expect(clip).toMatchObject(snapped(61_000, 91_000));
    expect((await listPersonalMoments(db, OWNER_ID, analysisId))[0]).toMatchObject({ title: "Rent caps", origin: "ask" });
    const results = toolResults(llm.calls[1]!);
    expect(results[0]).toContain(clip!.id);
    expect(results[1]).toContain("Housing");
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: "Made it [00:01:00]." });
    expect((done.toolCalls as AskToolCallRecord[]).map((r) => [r.name, r.ok, r.clipId])).toEqual([
      ["propose_clip", true, clip!.id],
      ["list_topics", true, undefined],
      ["verify_answer", true, undefined],
    ]);
    expect((await approvals(s.id, msg.id))[0]).toMatchObject({ id: action.id, status: "confirmed", resolution: { decision: "approve" } });
    expect(await threadOf(deps.checkpointer, msg.id)).toBeUndefined();
  });

  it("edit uses the edited start and end (snapped) and title", async () => {
    const { s, analysisId } = await seed();
    const msg = await ask(s.id, "Clip the rent part.");
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "Rent caps" }, "c1")), answer("Done.")]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "edit", edits: [{ id: "c1", args: { start: "00:02:01", end: "00:02:41", title: "Rents, edited" } }] });
    const [clip] = await listClips(db, OWNER_ID, s.id);
    expect(clip).toMatchObject(snapped(121_000, 161_000));
    expect((await listPersonalMoments(db, OWNER_ID, analysisId))[0]!.title).toBe("Rents, edited");
    expect(toolResults(llm.calls[1]!)[0]).toMatch(/The user edited this change before approving it\.$/);
    const [rec] = (await getAskMessage(db, msg.id))!.toolCalls as AskToolCallRecord[];
    expect(rec!.args).toEqual({ start: "00:02:01", end: "00:02:41", title: "Rents, edited" }); // the chip shows what was done
  });

  it("an edit that makes the change invalid is validated as usual: the model reads the error, nothing changes", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" }, "c1")), answer("Couldn't.")]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "edit", edits: [{ id: "c1", args: { start: "00:01:01", end: "00:01:02" } }] });
    expect(toolResults(llm.calls[1]!)[0]).toMatch(/^Error: After snapping/);
    expect(await listClips(db, OWNER_ID, s.id)).toEqual([]);
    expect((await getAskMessage(db, msg.id))!.status).toBe("done");
  });

  it("reject creates nothing and the model reads 'The user declined this change.'", async () => {
    const { s, momentIds } = await seed();
    const msg = await ask(s.id, "Clip it and approve the first moment.");
    const llm = new FakeToolLLM([
      toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" }), call("set_selection", { momentIds: [momentIds[0]], status: "approved" }), call("list_topics", {})),
      answer("Fine, nothing changed."),
    ]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    expect((action!.payload as ToolApprovalPayload).calls.map((c) => [c.name, c.summary])).toEqual([
      ["propose_clip", expect.stringMatching(/^Make a clip /)],
      ["set_selection", "Approve 1 moment: 'Moment 0'"],
    ]);
    expect((action!.payload as ToolApprovalPayload).calls[1]!.moments).toEqual([{ id: momentIds[0], title: "Moment 0", startMs: 0, endMs: 30_000 }]);
    await decide(deps, s.id, msg.id, { decision: "reject" });
    expect(await listClips(db, OWNER_ID, s.id)).toEqual([]);
    expect(await listSelections(db, OWNER_ID, s.id)).toEqual({});
    const [clipResult, selResult, topics] = toolResults(llm.calls[1]!);
    expect(clipResult).toBe(DECLINED);
    expect(selResult).toBe(DECLINED);
    expect(topics).toContain("Housing"); // read-only calls of the turn still run
    expect((await approvals(s.id, msg.id))[0]).toMatchObject({ status: "dismissed", resolution: { decision: "reject" } });
    expect(await getAskMessage(db, msg.id)).toMatchObject({ status: "done", text: "Fine, nothing changed." });
  });

  it("resuming the same action twice runs once (in turn and at the same time)", async () => {
    const { s } = await seed();
    for (const parallel of [false, true]) {
      const msg = await ask(s.id, "Clip it.");
      const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })), answer("Done.")]);
      const deps = depsFor(llm);
      await runAsk(deps, msg.id);
      const [action] = await approvals(s.id, msg.id);
      await resolveToolApproval(db, action!.id, { decision: "approve" });
      if (parallel) await Promise.all([resumeAsk(deps, action!.id), resumeAsk(deps, action!.id)]);
      else {
        await resumeAsk(deps, action!.id);
        await resumeAsk(deps, action!.id);
      }
      expect(llm.calls).toHaveLength(2);
      expect((await getAskMessage(db, msg.id))!.status).toBe("done");
    }
    expect(await listClips(db, OWNER_ID, s.id)).toHaveLength(2); // one per question
  });

  it("an action that is still pending, or of another kind, resumes nothing", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })), answer("Done.")]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    await resumeAsk(deps, action!.id);
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting");
    expect(llm.calls).toHaveLength(1);
  });

  it("the R31 cap holds across approved changes: a 4th change is refused without asking, more selections become a bulk confirm", async () => {
    const { s, momentIds } = await seed();
    const msg = await ask(s.id, "Three clips, then one more, then approve a moment.");
    const llm = new FakeToolLLM([
      toolStep(
        call("propose_clip", { start: "00:01:00", end: "00:01:30", title: "One" }),
        call("propose_clip", { start: "00:03:00", end: "00:03:30", title: "Two" }),
        call("propose_clip", { start: "00:05:00", end: "00:05:30", title: "Three" }),
      ),
      toolStep(call("propose_clip", { start: "00:07:00", end: "00:07:30", title: "Four" }), call("set_selection", { momentIds: [momentIds[1]], status: "approved" })),
      answer("Three clips made; the rest needs your confirmation."),
    ]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await listClips(db, OWNER_ID, s.id)).toHaveLength(3);
    const [fourth, sel] = toolResults(llm.calls[2]!);
    expect(fourth).toMatch(/^Error: .*confirm/i);
    expect(sel).toBe("Waiting for the user to confirm 1 changes.");
    const stored = (await listAskMessages(db, OWNER_ID, s.id)).find((m) => m.id === msg.id)!;
    expect(stored.actions.map((a) => [a.kind, a.status]).sort()).toEqual([
      ["bulk_selection", "pending"],
      ["tool_approval", "confirmed"],
    ]);
    expect(stored.status).toBe("done");
    expect((await listSelections(db, OWNER_ID, s.id))[momentIds[1]!]).toBeUndefined();
  });

  it("the removed-video sentence names the configured retention days (VIDEO_RETENTION_DAYS=7)", async () => {
    const { s } = await seed();
    await updateSession(db, s.id, { videoDeletedAt: new Date() });
    const msg = await ask(s.id, "Clip it.");
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:00:10", end: "00:00:40", title: "x" })), answer("No.")]);
    await runAsk({ ...depsFor(llm), retentionDays: 7 }, msg.id);
    expect(toolResults(llm.calls[1]!)[0]).toBe("Error: The video was removed after 7 days. Re-upload it to make new clips.");
  });

  it("a change that can only fail is not put to the journalist: the model reads the error at once", async () => {
    const { s } = await seed();
    await updateSession(db, s.id, { videoDeletedAt: new Date() });
    const msg = await ask(s.id, "Clip it.");
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:00:10", end: "00:00:40", title: "x" })), answer("No.")]);
    await runAsk(depsFor(llm), msg.id);
    expect(toolResults(llm.calls[1]!)[0]).toBe("Error: The video was removed after 14 days. Re-upload it to make new clips.");
    expect(await approvals(s.id, msg.id)).toEqual([]);
    expect((await getAskMessage(db, msg.id))!.status).toBe("done");
  });

  it("two approvals in one answer: each turn pauses once, and a stale resume of the first is ignored", async () => {
    const { s } = await seed();
    const existing = await createClip(db, { sessionId: s.id, ownerId: OWNER_ID, startMs: 600_000, endMs: 630_000, actor: "user" });
    const msg = await ask(s.id, "Clip it, then trim my clip.");
    const llm = new FakeToolLLM([
      toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })),
      toolStep(call("trim_clip", { clipId: existing.id, start: "00:10:05", end: "00:10:25" })),
      answer("Both done."),
    ]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    const first = await decide(deps, s.id, msg.id, { decision: "approve" });
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting");
    const second = (await approvals(s.id, msg.id)).find((a) => a.status === "pending")!;
    expect((second.payload as ToolApprovalPayload).step).toBe(2);
    expect((second.payload as ToolApprovalPayload).calls[0]!.summary).toMatch(/^Change clip 2 00:10:00–00:10:30 to /);
    await resumeAsk(deps, first.id); // a redelivered job of the first decision
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting");
    expect(llm.calls).toHaveLength(2);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await getAskMessage(db, msg.id)).toMatchObject({ status: "done", text: "Both done." });
  });
});

describe("Verify before answering", () => {
  // In the seeded transcript "word10 word11 word12 word13" is said at 00:00:05; "word99" exists, elsewhere.
  const RIGHT = 'Speaker A said "word10 word11 word12 word13" [00:00:05].';
  const WRONG = 'Speaker A said "word10 word11 word99 word13" [00:00:05].';
  const verifyChip = (calls: unknown) => (calls as AskToolCallRecord[]).find((r) => r.name === "verify_answer");

  it("a correct quote passes with one agent turn; the chip says All checked", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "What did A say?");
    const llm = new FakeToolLLM([answer(RIGHT)]);
    await runAsk(depsFor(llm), msg.id);
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: RIGHT });
    expect(llm.calls).toHaveLength(1);
    expect(verifyChip(done.toolCalls)).toMatchObject({ result: "All checked", ok: true });
  });

  it("a wrong quote triggers one retry with what wasn't supported, and the corrected answer passes", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "What did A say?");
    const llm = new FakeToolLLM([answer(WRONG), answer(RIGHT)]);
    await runAsk(depsFor(llm), msg.id);
    expect(llm.calls).toHaveLength(2);
    const retry = llm.calls[1]!.messages;
    expect(retry.at(-2)).toMatchObject({ role: "assistant", text: WRONG });
    expect(retry.at(-1)).toMatchObject({ role: "user", text: expect.stringContaining("Verification: these parts weren't supported by the transcript:") });
    expect((retry.at(-1) as { text: string }).text).toContain("“word10 word11 word99 word13”");
    expect((retry.at(-1) as { text: string }).text).toContain("Look again with the tools and correct or drop them.");
    expect((retry.at(-1) as { text: string }).text).toContain("without mentioning this check or a previous answer");
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: RIGHT });
    expect(verifyChip(done.toolCalls)).toMatchObject({ result: "All checked", ok: true });
  });

  it("three wrong answers end with \"I couldn't confirm:\" after exactly 2 retries, never looping", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "What did A say?");
    const llm = new FakeToolLLM([answer(WRONG), answer(WRONG), answer(WRONG), answer(RIGHT)]);
    await runAsk(depsFor(llm), msg.id);
    expect(VERIFY_RETRIES).toBe(2);
    expect(llm.calls).toHaveLength(1 + VERIFY_RETRIES);
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: `${WRONG}\n\n${COULDNT_CONFIRM}“word10 word11 word99 word13”` });
    expect(verifyChip(done.toolCalls)).toMatchObject({ result: "1 part couldn't be confirmed", ok: false });
  });

  it("a cited sentence the judge finds unsupported is sent back like a wrong quote", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Rents?");
    const verdicts = (v: string) => ({ verdicts: [{ claim: 1, reason: "r", verdict: v }] });
    const judge = new FakeLLM([verdicts("unsupported"), verdicts("supported")]);
    const llm = new FakeToolLLM([answer("Rents rose [00:01:00]."), answer("Rents were discussed [00:01:00].")]);
    await runAsk(depsFor(llm, new MemorySaver(), noSearch, judge), msg.id);
    expect(judge.calls).toHaveLength(2);
    expect(judge.calls[0]!.user).toContain("Claim 1: Rents rose [00:01:00].");
    expect(judge.calls[0]!.user).toContain("[00:00:15] A: word30"); // 00:01:00 − 45 s
    expect((await getAskMessage(db, msg.id))!.text).toBe("Rents were discussed [00:01:00].");
  });

  it("the judge failing leaves the answer unchanged, with a chip saying it couldn't be checked", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Rents?");
    const judge = new FakeLLM([
      () => {
        throw new Error("529 overloaded");
      },
    ]);
    const llm = new FakeToolLLM([answer("Rents rose [00:01:00].")]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await runAsk(depsFor(llm, new MemorySaver(), noSearch, judge), msg.id);
    err.mockRestore();
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: "Rents rose [00:01:00]." });
    expect(llm.calls).toHaveLength(1);
    expect(verifyChip(done.toolCalls)).toMatchObject({ result: "Couldn't be checked", ok: true });
  });

  it("a translated quote is judged as a claim, not failed as a wrong quote", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "What did A promise?");
    const judge = new FakeLLM([(c: { user: string }) => ({ verdicts: [...c.user.matchAll(/^Claim (\d+):/gm)].map((m) => ({ claim: Number(m[1]), reason: "r", verdict: "supported" })) })]);
    const text = 'Speaker A promised "we will build cheaper homes for everyone" [00:01:00].';
    const llm = new FakeToolLLM([answer(text)]);
    await runAsk(depsFor(llm, new MemorySaver(), noSearch, judge), msg.id);
    expect(llm.calls).toHaveLength(1);
    expect(judge.calls[0]!.user).toContain("we will build cheaper homes for everyone");
    expect(await getAskMessage(db, msg.id)).toMatchObject({ status: "done", text });
  });

  it("NOT_IN_DATA is never verified and gets no chip", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Weather?");
    const judge = new FakeLLM([]);
    await runAsk(depsFor(new FakeToolLLM([answer(NOT_IN_DATA)]), new MemorySaver(), noSearch, judge), msg.id);
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: NOT_IN_DATA });
    expect(verifyChip(done.toolCalls)).toBeUndefined();
    expect(judge.calls).toHaveLength(0);
  });

  it("a retry that runs out of steps keeps the earlier answer with the couldn't-confirm line", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "What did A say?");
    const lookup = () => toolStep(call("list_topics", {}));
    const llm = new FakeToolLLM([answer(WRONG), ...Array.from({ length: MAX_ASK_STEPS - 1 }, lookup)]);
    await runAsk(depsFor(llm), msg.id);
    expect(llm.calls).toHaveLength(MAX_ASK_STEPS);
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: `${WRONG}\n\n${COULDNT_CONFIRM}“word10 word11 word99 word13”` });
    expect(verifyChip(done.toolCalls)).toMatchObject({ result: "1 part couldn't be confirmed", ok: false });
  });

  it("a retry that pauses for approval and resumes keeps its count: still exactly 2 retries", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "What did A say? Clip it.");
    const llm = new FakeToolLLM([
      answer(WRONG),
      toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })),
      answer(WRONG),
      answer(WRONG),
      answer(RIGHT),
    ]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting"); // paused inside the first retry
    expect((llm.calls[1]!.messages.at(-1) as { text: string }).text).toContain("Don't repeat changes already made.");
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(llm.calls).toHaveLength(4); // the 2nd retry was the last: RIGHT is never asked for
    const done = (await getAskMessage(db, msg.id))!;
    expect(done.text).toBe(`${WRONG}\n\n${COULDNT_CONFIRM}“word10 word11 word99 word13”`);
    expect(verifyChip(done.toolCalls)).toMatchObject({ args: { rounds: 2 }, ok: false });
    expect(await listClips(db, OWNER_ID, s.id)).toHaveLength(1);
  });

  it("the couldn't-confirm line never appears twice, even when the model writes one itself", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "What did A say?");
    const own = `${WRONG}\n\n${COULDNT_CONFIRM}the exact wording`;
    const llm = new FakeToolLLM([answer(own), answer(own), answer(own)]);
    await runAsk(depsFor(llm), msg.id);
    const { text } = (await getAskMessage(db, msg.id))!;
    expect(text.split(COULDNT_CONFIRM)).toHaveLength(2);
    expect(text).toBe(`${WRONG}\n\n${COULDNT_CONFIRM}the exact wording; “word10 word11 word99 word13”`);
  });

  it("an answer paused for approval is verified only once it is final", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const judge = new FakeLLM([{ verdicts: [{ claim: 1, reason: "r", verdict: "supported" }] }]);
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })), answer("Made it [00:01:00].")]);
    const deps = depsFor(llm, new MemorySaver(), noSearch, judge);
    await runAsk(deps, msg.id);
    expect(judge.calls).toHaveLength(0);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(judge.calls).toHaveLength(1);
    expect(verifyChip((await getAskMessage(db, msg.id))!.toolCalls)).toMatchObject({ result: "All checked" });
  });
});

describe("handleAskResume", () => {
  const FIRST = { retryCount: 0, retryLimit: 2 };
  const LAST = { retryCount: 2, retryLimit: 2 };

  it("a card stored without its interrupt checkpoint (crash in between) still continues once decided", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const saver = new FlakySaver();
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })), answer("Done.")]);
    const deps = depsFor(llm, saver);
    saver.dropInterrupts = true;
    await runAsk(deps, msg.id);
    saver.dropInterrupts = false;
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting");
    const stored = await (await import("./askGraph.js")).buildAskGraph(deps, saver).getState({ configurable: { thread_id: msg.id } });
    expect(stored.next).toEqual(["approve"]);
    expect(stored.tasks.flatMap((t) => t.interrupts)).toEqual([]); // the checkpoint holds no interrupt
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await getAskMessage(db, msg.id)).toMatchObject({ status: "done", text: "Done." });
    expect(await listClips(db, OWNER_ID, s.id)).toHaveLength(1);
  });

  it("a resume that gives up before claiming fails the answer on the final attempt (its card is decided), not before", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const saver = new FlakySaver();
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })), answer("never")]);
    const deps = depsFor(llm, saver);
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    await resolveToolApproval(db, action!.id, { decision: "approve" });
    saver.failReads = true;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(handleAskResume(deps, { actionId: action!.id }, FIRST)).rejects.toThrow("connection reset");
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting");
    await expect(handleAskResume(deps, { actionId: action!.id }, LAST)).rejects.toThrow("connection reset");
    err.mockRestore();
    saver.failReads = false;
    expect(await getAskMessage(db, msg.id)).toMatchObject({ status: "failed", text: ASK_FAILED });
    expect(await threadOf(saver, msg.id)).toBeUndefined();
    expect(await listClips(db, OWNER_ID, s.id)).toEqual([]);
  });

  it("a paused answer whose thread is gone (retention) ends failed with a friendly line", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })), answer("Done.")]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    await deps.checkpointer.deleteThread(msg.id);
    const [action] = await approvals(s.id, msg.id);
    await resolveToolApproval(db, action!.id, { decision: "reject" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await handleAskResume(deps, { actionId: action!.id }, FIRST);
    err.mockRestore();
    expect(await getAskMessage(db, msg.id)).toMatchObject({ status: "failed", text: ASK_CANT_CONTINUE });
    expect(llm.calls).toHaveLength(1);
  });

  it("a transient error before any change puts the answer back to waiting and rethrows; the retry continues", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const llm = new FakeToolLLM([
      toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })),
      () => {
        throw new Error("529 overloaded");
      },
      answer("Fine, nothing made."),
    ]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    await resolveToolApproval(db, action!.id, { decision: "reject" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(handleAskResume(deps, { actionId: action!.id }, FIRST)).rejects.toThrow("529 overloaded");
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting");
    await handleAskResume(deps, { actionId: action!.id }, { retryCount: 1, retryLimit: 2 });
    err.mockRestore();
    expect(await getAskMessage(db, msg.id)).toMatchObject({ status: "done", text: "Fine, nothing made." });
    expect(toolResults(llm.calls[2]!)).toEqual([DECLINED]); // the retry reran only the failed model turn
  });

  it("an error after an approved change fails at once, keeps the chip, deletes the thread", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const llm = new FakeToolLLM([
      toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })),
      () => {
        throw new Error("socket hang up");
      },
    ]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    await resolveToolApproval(db, action!.id, { decision: "approve" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await handleAskResume(deps, { actionId: action!.id }, FIRST);
    err.mockRestore();
    const failed = (await getAskMessage(db, msg.id))!;
    expect(failed).toMatchObject({ status: "failed", text: ASK_FAILED });
    expect(failed.toolCalls).toEqual([expect.objectContaining({ name: "propose_clip", ok: true })]);
    expect(await listClips(db, OWNER_ID, s.id)).toHaveLength(1);
    expect(await threadOf(deps.checkpointer, msg.id)).toBeUndefined();
  });

  it("a retry that finds the resumed answer running (an attempt died) fails it instead of applying again", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it.");
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "x" })), answer("never")]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    await resolveToolApproval(db, action!.id, { decision: "approve" });
    const { claimWaitingAskMessage } = await import("@digestor/core/server");
    expect(await claimWaitingAskMessage(db, msg.id)).toBe(true); // the attempt that crashed
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await handleAskResume(deps, { actionId: action!.id }, { retryCount: 1, retryLimit: 2 });
    err.mockRestore();
    expect(await getAskMessage(db, msg.id)).toMatchObject({ status: "failed", text: ASK_FAILED });
    expect(await listClips(db, OWNER_ID, s.id)).toEqual([]);
  });
});

describe("Clip packages (C3)", () => {
  const fmt = (ms: number) => new Date(ms).toISOString().slice(11, 19);
  const three = [
    { start: "00:01:01", end: "00:01:31", title: "One" },
    { start: "00:03:01", end: "00:03:41", title: "Two" },
    { start: "00:05:01", end: "00:05:31", title: "Three" },
  ];
  /** Records every job the tools send, as main.ts's pg-boss sender would receive it. */
  const sender = () => {
    const sent: { queue: string; data: Record<string, string>; key: string }[] = [];
    return { sent, send: async (queue: string, data: Record<string, string>, key: string) => void sent.push({ queue, data, key }) };
  };

  it("a package pauses for approval with its snapped clips, format and subtitle language; nothing is made yet", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "3 clips on rents for Instagram");
    const c = call("make_clip_package", { clips: three, format: "9:16", subtitles: "en" }, "pkg");
    const jobs = sender();
    const llm = new FakeToolLLM([toolStep(c), answer("Made them.")]);
    await runAsk({ ...depsFor(llm), send: jobs.send }, msg.id);
    expect((await getAskMessage(db, msg.id))!.status).toBe("waiting");
    const [action] = await approvals(s.id, msg.id);
    const ranges = [snapped(61_000, 91_000), snapped(181_000, 221_000), snapped(301_000, 331_000)];
    const [only, ...more] = (action!.payload as ToolApprovalPayload).calls;
    expect(more).toEqual([]);
    expect(only).toMatchObject({
      id: "pkg",
      name: "make_clip_package",
      package: { clips: ranges.map((r, i) => ({ ...r, title: three[i]!.title })), format: "9:16", subtitles: "en" },
    });
    expect(only!.summary).toBe(`Make 3 clips (9:16) with English subtitle drafts: ${ranges.map((r, i) => `${fmt(r.startMs)}–${fmt(r.endMs)} '${three[i]!.title}'`).join(", ")}`);
    expect(await listClips(db, OWNER_ID, s.id)).toEqual([]);
    expect(jobs.sent).toEqual([]);
  });

  it("approved with 2 of 3 picked: 2 clips in 9:16, a subtitle draft and a plain render each, burned subtitles left to the journalist", async () => {
    const { s, analysisId } = await seed();
    const msg = await ask(s.id, "3 clips on rents for Instagram");
    const jobs = sender();
    const llm = new FakeToolLLM([toolStep(call("make_clip_package", { clips: three, format: "16:9", subtitles: null }, "pkg")), answer("Made two.")]);
    const deps = { ...depsFor(llm), send: jobs.send };
    await runAsk(deps, msg.id);
    const picked = [three[0]!, { ...three[2]!, title: "Three, edited" }];
    await decide(deps, s.id, msg.id, { decision: "edit", edits: [{ id: "pkg", args: { clips: picked, format: "9:16", subtitles: "en" } }] });

    const clips = (await listClips(db, OWNER_ID, s.id)).sort((a, b) => a.startMs - b.startMs);
    expect(clips.map((c) => ({ startMs: c.startMs, endMs: c.endMs, format: c.format, renderStatus: c.renderStatus }))).toEqual([
      { ...snapped(61_000, 91_000), format: "9:16", renderStatus: "queued" },
      { ...snapped(301_000, 331_000), format: "9:16", renderStatus: "queued" },
    ]);
    const tracks = await Promise.all(clips.map((c) => listTracks(db, c.id)));
    expect(tracks.map((ts) => ts.map((t) => [t.language, t.status, t.approvedAt]))).toEqual([[["en", "preparing", null]], [["en", "preparing", null]]]);
    expect(jobs.sent.filter((j) => j.queue === QUEUES.prepareTrack).map((j) => j.data.trackId).sort()).toEqual(tracks.map((ts) => ts[0]!.id).sort());
    expect(jobs.sent.filter((j) => j.queue === QUEUES.renderClip).map((j) => j.data.clipId).sort()).toEqual(clips.map((c) => c.id).sort());
    expect(jobs.sent.map((j) => j.queue).filter((q) => q !== QUEUES.prepareTrack && q !== QUEUES.renderClip && q !== QUEUES.checkMoment)).toEqual([]); // never a burn
    expect(jobs.sent.every((j) => j.key === (j.data.trackId ?? j.data.clipId ?? j.data.momentId))).toBe(true);
    const moments = await listPersonalMoments(db, OWNER_ID, analysisId);
    // Each new moment's clip checks are claimed and sent, so Prepare doesn't sit on "Checking…".
    expect(jobs.sent.filter((j) => j.queue === QUEUES.checkMoment).map((j) => j.data.momentId).sort()).toEqual(moments.map((m) => m.id).sort());
    expect(await Promise.all(moments.map((m) => claimMomentCheck(db, m.id)))).toEqual([false, false]); // already claimed
    expect(moments.map((m) => m.title).sort()).toEqual(["One", "Three, edited"]);
    const selections = await listSelections(db, OWNER_ID, s.id);
    expect(moments.every((m) => selections[m.id] === "approved")).toBe(true);
    const [rec] = (await getAskMessage(db, msg.id))!.toolCalls as AskToolCallRecord[];
    expect(rec).toMatchObject({ name: "make_clip_package", ok: true, clipIds: expect.arrayContaining(clips.map((c) => c.id)) });
    expect(toolResults(llm.calls[1]!)[0]).toMatch(/^Created 2 clips \(9:16\)/);
  });

  it("the whole package is one change for the cap of 3: two more clips may follow, a third is refused", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "A package, then three more clips.");
    const jobs = sender();
    const llm = new FakeToolLLM([
      toolStep(call("make_clip_package", { clips: three, format: "9:16", subtitles: null })),
      toolStep(
        call("propose_clip", { start: "00:07:00", end: "00:07:30", title: "Four" }),
        call("propose_clip", { start: "00:09:00", end: "00:09:30", title: "Five" }),
        call("propose_clip", { start: "00:11:00", end: "00:11:30", title: "Six" }),
      ),
      answer("Done."),
    ]);
    const deps = { ...depsFor(llm), send: jobs.send };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    const second = (await approvals(s.id, msg.id)).find((a) => a.status === "pending")!;
    expect((second.payload as ToolApprovalPayload).calls).toHaveLength(2);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await listClips(db, OWNER_ID, s.id)).toHaveLength(5);
    expect(toolResults(llm.calls[2]!)[2]).toMatch(/^Error: .*confirm/i);
    expect(jobs.sent.filter((j) => j.queue === QUEUES.prepareTrack)).toEqual([]); // no subtitle language asked
  });

  it("a YouTube video's channel is the credit line before the render starts (Prepare would set it and make the render stale)", async () => {
    const { s } = await seed();
    await updateSession(db, s.id, { source: "youtube", metadata: { channel: " City Radio " } });
    const msg = await ask(s.id, "2 clips");
    let creditsAtRender: (string | null)[] = [];
    const send = async (queue: string, data: Record<string, string>) => {
      if (queue === QUEUES.renderClip) creditsAtRender = [...creditsAtRender, (await listClips(db, OWNER_ID, s.id)).find((c) => c.id === data.clipId)!.credit];
    };
    const llm = new FakeToolLLM([toolStep(call("make_clip_package", { clips: three.slice(0, 2), format: "9:16", subtitles: null })), answer("Done.")]);
    const deps = { ...depsFor(llm), send };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(creditsAtRender).toEqual(["City Radio", "City Radio"]);
  });

  it("an answer quoting the titles of the clips it made is not sent back as a misquote", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "2 clips");
    const clips = [{ ...three[0]!, title: "Rent caps in the whole city" }, three[1]!];
    const llm = new FakeToolLLM([
      toolStep(call("make_clip_package", { clips, format: "9:16", subtitles: null })),
      answer("I made „Rent caps in the whole city“ and one more."),
    ]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(llm.calls).toHaveLength(2); // no verification retry
    const done = (await getAskMessage(db, msg.id))!;
    expect(done.text).toBe("I made „Rent caps in the whole city“ and one more.");
    expect((done.toolCalls as AskToolCallRecord[]).map((r) => r.name)).toEqual(["make_clip_package"]); // nothing left to check: no verify chip
  });

  it("in a trial (sensitive profile) the package makes clips and subtitle drafts but never renders", async () => {
    const { s, analysisId } = await seed();
    await db.execute(sql`update analysis_versions set profile = 'trial' where id = ${analysisId}`);
    const msg = await ask(s.id, "2 clips");
    const jobs = sender();
    const llm = new FakeToolLLM([toolStep(call("make_clip_package", { clips: three.slice(0, 2), format: "16:9", subtitles: "en" })), answer("Done.")]);
    const deps = { ...depsFor(llm), send: jobs.send };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    const clips = await listClips(db, OWNER_ID, s.id);
    expect(clips.map((c) => c.renderStatus)).toEqual(["none", "none"]);
    expect(jobs.sent.map((j) => j.queue)).toEqual([QUEUES.prepareTrack, QUEUES.checkMoment, QUEUES.prepareTrack, QUEUES.checkMoment]); // checks still run
    expect(toolResults(llm.calls[1]!)[0]).toMatch(/No renders were started/);
  });

  it("an approved propose_clip claims and sends its moment's checks; a failed send gives the claim back", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it");
    const jobs = sender();
    const llm = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "One" })), answer("Made it.")]);
    const deps = { ...depsFor(llm), send: jobs.send };
    await runAsk(deps, msg.id);
    expect(jobs.sent).toEqual([]); // nothing before the approval
    await decide(deps, s.id, msg.id, { decision: "approve" });
    const [clip] = await listClips(db, OWNER_ID, s.id);
    expect(jobs.sent).toEqual([{ queue: QUEUES.checkMoment, data: { momentId: clip!.momentId }, key: clip!.momentId }]);
    expect(await claimMomentCheck(db, clip!.momentId!)).toBe(false); // already claimed

    const msg2 = await ask(s.id, "Another one");
    const llm2 = new FakeToolLLM([toolStep(call("propose_clip", { start: "00:03:01", end: "00:03:41", title: "Two" })), answer("Made it.")]);
    const failing = async () => { throw new Error("queue down"); };
    const deps2 = { ...depsFor(llm2), send: failing };
    await runAsk(deps2, msg2.id);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await decide(deps2, s.id, msg2.id, { decision: "approve" });
    err.mockRestore();
    const second = (await listClips(db, OWNER_ID, s.id)).find((c) => c.id !== clip!.id)!;
    expect((await getAskMessage(db, msg2.id))!.status).toBe("done"); // the clip stands; Prepare's poll asks again
    expect(await claimMomentCheck(db, second.momentId!)).toBe(true); // the claim was given back
  });

  it("a package that fails partway keeps the ids of the clips it made, so Undo can remove them", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "3 clips");
    const llm = new FakeToolLLM([toolStep(call("make_clip_package", { clips: three, format: "9:16", subtitles: null })), answer("never")]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    // The first clip's transaction goes through, the second one fails.
    let transactions = 0;
    const flaky = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (...args: unknown[]) => (++transactions >= 2 ? Promise.reject(new Error("connection reset")) : (target.transaction as (...a: unknown[]) => unknown)(...args));
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const pending = (await approvals(s.id, msg.id)).find((a) => a.status === "pending")!;
    await resolveToolApproval(db, pending.id, { decision: "approve" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await handleAskResume({ ...deps, db: flaky }, { actionId: pending.id }, { retryCount: 0, retryLimit: 2 });
    err.mockRestore();
    const made = await listClips(db, OWNER_ID, s.id);
    expect(made).toHaveLength(1);
    const failed = (await getAskMessage(db, msg.id))!;
    expect(failed.status).toBe("failed");
    expect(failed.toolCalls).toEqual([expect.objectContaining({ name: "make_clip_package", ok: false, clipIds: [made[0]!.id] })]);
  });

  it("a rejected clip's title is no name: quoting it is still checked", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clip it");
    const quote = "word1 word2 word3 word9";
    const llm = new FakeToolLLM([
      toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: quote })),
      answer(`I did not make „${quote}“.`),
      answer("I did not make that clip."),
    ]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "reject" });
    expect(llm.calls).toHaveLength(3); // sent back once as a misquote
  });

  it("a session whose video was removed refuses the package with the VIDEO_REMOVED sentence, without a card", async () => {
    const { s } = await seed();
    await updateSession(db, s.id, { videoDeletedAt: new Date() });
    const msg = await ask(s.id, "3 clips for Instagram");
    const jobs = sender();
    const llm = new FakeToolLLM([toolStep(call("make_clip_package", { clips: three, format: "9:16", subtitles: "en" })), answer("No.")]);
    await runAsk({ ...depsFor(llm), send: jobs.send }, msg.id);
    expect(toolResults(llm.calls[1]!)[0]).toBe("Error: The video was removed after 14 days. Re-upload it to make new clips.");
    expect(await approvals(s.id, msg.id)).toEqual([]);
    expect(jobs.sent).toEqual([]);
  });

  it("a subtitle language that isn't offered, or a clip too short, is refused before the card", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Clips please");
    const llm = new FakeToolLLM([
      toolStep(call("make_clip_package", { clips: three, format: "9:16", subtitles: "tlh" })),
      toolStep(call("make_clip_package", { clips: [three[0]!, { start: "00:02:00", end: "00:02:01", title: "Tiny" }], format: "9:16", subtitles: null })),
      answer("Couldn't."),
    ]);
    await runAsk({ ...depsFor(llm), send: sender().send }, msg.id);
    expect(toolResults(llm.calls[1]!)[0]).toMatch(/^Error: .*subtitle language "tlh"/);
    expect(toolResults(llm.calls[2]!)[0]).toMatch(/^Error: clip 2 .*After snapping/);
    expect(await approvals(s.id, msg.id)).toEqual([]);
  });

  it("a job that can't be queued leaves the clip without a render or that draft, and says so; the other clips go on", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "2 clips");
    const sent: string[] = [];
    let n = 0;
    const send = async (queue: string, data: Record<string, string>) => {
      if (n++ === 0) throw new Error("queue down");
      sent.push(`${queue}:${data.trackId ?? data.clipId}`);
    };
    const llm = new FakeToolLLM([toolStep(call("make_clip_package", { clips: three.slice(0, 2), format: "9:16", subtitles: "en" })), answer("Done.")]);
    const deps = { ...depsFor(llm), send };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    err.mockRestore();
    const clips = await listClips(db, OWNER_ID, s.id);
    expect(clips).toHaveLength(2);
    const tracks = (await Promise.all(clips.map((c) => listTracks(db, c.id)))).flat();
    expect(tracks).toHaveLength(1); // the first draft couldn't be queued: its row is gone, so Prepare offers the language again
    expect(clips.map((c) => c.renderStatus).sort()).toEqual(["queued", "queued"]);
    expect(sent.filter((j) => !j.startsWith(QUEUES.checkMoment))).toHaveLength(3);
    expect(sent.filter((j) => j.startsWith(QUEUES.checkMoment))).toHaveLength(2); // each clip's checks
    expect(toolResults(llm.calls[1]!)[0]).toMatch(/Couldn't start 1 subtitle draft/);
    expect((await getAskMessage(db, msg.id))!.status).toBe("done");
  });
});


describe("stale approval cards", () => {
  async function pausedTrim(calls: "one" | "two" = "one") {
    const { s } = await seed();
    const clip1 = await createClip(db, { sessionId: s.id, ownerId: OWNER_ID, startMs: 300_000, endMs: 330_000, actor: "user" });
    const clip2 = await createClip(db, { sessionId: s.id, ownerId: OWNER_ID, startMs: 600_000, endMs: 630_000, actor: "user" });
    const msg = await ask(s.id, "Trim my clips.");
    const trims = [call("trim_clip", { clipId: clip2.id, start: "00:10:05", end: "00:10:25" })];
    if (calls === "two") trims.unshift(call("trim_clip", { clipId: clip1.id, start: "00:05:05", end: "00:05:25" }));
    const llm = new FakeToolLLM([toolStep(...trims), answer("Done.")]);
    const deps = depsFor(llm);
    await runAsk(deps, msg.id);
    return { s, clip1, clip2, msg, llm, deps };
  }
  const manual = { startMs: 601_000, endMs: 629_000 };

  it("the card records the clip's number and edit version", async () => {
    const { s, clip2, msg } = await pausedTrim();
    const [card] = await approvals(s.id, msg.id);
    expect((card!.payload as ToolApprovalPayload).calls[0]!.clips).toEqual([{ id: clip2.id, n: 2, version: 0 }]);
  });

  it("stale-card refusal: a clip trimmed by hand after the card was made is not changed on approve", async () => {
    const { s, clip2, msg, llm, deps } = await pausedTrim();
    await updateClip(db, clip2.id, manual, "user");
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await getClip(db, clip2.id)).toMatchObject(manual);
    expect(toolResults(llm.calls.at(-1)!)[0]).toContain("Clip 2 changed since this card was made");
  });

  it("a card with two calls applies neither when one clip went stale", async () => {
    const { s, clip1, clip2, msg, llm, deps } = await pausedTrim("two");
    await updateClip(db, clip2.id, manual, "user");
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await getClip(db, clip1.id)).toMatchObject({ startMs: 300_000, endMs: 330_000 });
    expect(await getClip(db, clip2.id)).toMatchObject(manual);
    const results = toolResults(llm.calls.at(-1)!);
    expect(results).toHaveLength(2);
    for (const r of results) expect(r).toContain("Nothing was changed");
  });

  it("a manual trim after the route's check is still refused at apply time", async () => {
    const { s, clip2, msg, llm, deps } = await pausedTrim();
    const pending = (await approvals(s.id, msg.id)).find((a) => a.status === "pending")!;
    expect(await resolveToolApproval(db, pending.id, { decision: "approve" })).toBe(true); // the route's check passed here
    await updateClip(db, clip2.id, manual, "user");
    await resumeAsk(deps, pending.id);
    expect(await getClip(db, clip2.id)).toMatchObject(manual);
    expect(toolResults(llm.calls.at(-1)!)[0]).toContain("Clip 2 changed since this card was made");
  });

  it("a card the route refused as stale tells the model so, not 'declined'; a plain reject still reads declined", async () => {
    const stale = await pausedTrim();
    await decide(stale.deps, stale.s.id, stale.msg.id, { decision: "reject", stale: [{ n: 2, removed: false }] });
    const text = toolResults(stale.llm.calls.at(-1)!)[0]!;
    expect(text).toContain("Clip 2 changed since this card was made");
    expect(text).not.toContain(DECLINED);
    const plain = await pausedTrim();
    await decide(plain.deps, plain.s.id, plain.msg.id, { decision: "reject" });
    expect(toolResults(plain.llm.calls.at(-1)!)[0]).toBe(DECLINED);
  });

  it("a clip removed while the card waits is refused as removed", async () => {
    const { s, clip2, msg, llm, deps } = await pausedTrim();
    await deleteClip(db, clip2.id, "user");
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(toolResults(llm.calls.at(-1)!)[0]).toContain("removed");
    expect(await getClip(db, clip2.id)).toBeNull();
  });
});


describe("update_clip", () => {
  const sender = () => {
    const sent: { queue: string; data: Record<string, string>; key: string }[] = [];
    return { sent, send: async (queue: string, data: Record<string, string>, key: string) => void sent.push({ queue, data, key }) };
  };
  async function threeClips() {
    const seeded = await seed();
    const mk = (startMs: number, endMs: number, momentId?: string) =>
      createClip(db, { sessionId: seeded.s.id, ownerId: OWNER_ID, startMs, endMs, format: "9:16", ...(momentId ? { momentId } : {}), actor: "user" });
    const clip1 = await mk(60_000, 90_000);
    const clip2 = await mk(180_000, 210_000);
    const clip3 = await mk(300_000, 330_000);
    return { ...seeded, clip1, clip2, clip3 };
  }

  it("update_clip plan and apply: the card names clip 3, approve makes it 16:9 with a Portuguese draft", async () => {
    const { s, clip3 } = await threeClips();
    const msg = await ask(s.id, "Make clip 3 for X with Portuguese subtitles.");
    const jobs = sender();
    const llm = new FakeToolLLM([
      toolStep(call("list_clips", {})),
      toolStep(call("update_clip", { clipId: clip3.id, format: "16:9", addSubtitles: "pt" }, "upd")),
      answer("Done."),
    ]);
    const deps = { ...depsFor(llm), send: jobs.send };
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    const [card] = (action!.payload as ToolApprovalPayload).calls;
    expect(card).toMatchObject({ name: "update_clip", summary: expect.stringContaining("Change clip 3"), clips: [{ n: 3 }] });
    expect(card!.summary).toBe("Change clip 3: format 16:9 (crop back to the centre), add Portuguese subtitle draft");
    expect(await getClip(db, clip3.id)).toMatchObject({ format: "9:16" }); // nothing before approval
    expect(jobs.sent).toEqual([]);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await getClip(db, clip3.id)).toMatchObject({ format: "16:9", cropOffset: 0 });
    const [track] = await listTracks(db, clip3.id);
    expect(track).toMatchObject({ language: "pt", status: "preparing" });
    expect(jobs.sent.map((j) => j.queue)).toEqual([QUEUES.prepareTrack]); // never a burn or an export
    expect(jobs.sent[0]).toMatchObject({ data: { trackId: track!.id }, key: track!.id });
    const stored = await getAskMessage(db, msg.id);
    expect((stored!.toolCalls as AskToolCallRecord[]).find((c) => c.name === "update_clip")).toMatchObject({ ok: true, clipId: clip3.id });
  });

  it("a subtitle draft that can't be queued is removed and the model is told", async () => {
    const { s, clip3 } = await threeClips();
    const msg = await ask(s.id, "Add Portuguese subtitles to clip 3.");
    const llm = new FakeToolLLM([toolStep(call("update_clip", { clipId: clip3.id, addSubtitles: "pt", credit: "Agência" })), answer("Done.")]);
    const deps = { ...depsFor(llm), send: async () => { throw new Error("queue down"); } };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await listTracks(db, clip3.id)).toEqual([]);
    expect(await getClip(db, clip3.id)).toMatchObject({ credit: "Agência" });
    expect(toolResults(llm.calls.at(-1)!)[0]).toMatch(/Couldn't start the Portuguese subtitle draft/);
  });

  it("a draft that can't be queued doesn't make a second change to the same clip in that card stale", async () => {
    const { s, clip3 } = await threeClips();
    const msg = await ask(s.id, "Add Portuguese subtitles to clip 3 and credit it.");
    const llm = new FakeToolLLM([
      toolStep(call("update_clip", { clipId: clip3.id, addSubtitles: "pt" }), call("update_clip", { clipId: clip3.id, credit: "Agência" })),
      answer("Done."),
    ]);
    const deps = { ...depsFor(llm), send: async () => { throw new Error("queue down"); } };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    const [first, second] = toolResults(llm.calls.at(-1)!);
    expect(first).toMatch(/Couldn't start the Portuguese subtitle draft/);
    expect(second).not.toContain("changed since");
    expect(await getClip(db, clip3.id)).toMatchObject({ credit: "Agência" });
    expect(await listTracks(db, clip3.id)).toEqual([]);
  });

  it("apply mode: a clip at another version than the card's gets the stale text with the card's number; nothing changes", async () => {
    const { s, clip2, clip3 } = await threeClips();
    const msg = await ask(s.id, "Make clip 3 16:9.");
    const { ctx } = await loadAskRun({ db, search: noSearch, send: sender().send }, msg);
    const apply = (clipId: string, n: number, args: Record<string, unknown>) =>
      runTool(
        { ...ctx, mode: "apply", callId: "c1", approved: new Set(["c1"]), versions: new Map([[clipId, 0]]), numbers: new Map([[clipId, n]]) },
        { id: "c1", name: "update_clip", args: { clipId, ...args } },
      );
    await updateClip(db, clip3.id, { credit: "By hand" }, "user");
    expect(await apply(clip3.id, 3, { format: "16:9" })).toMatchObject({ ok: false, text: `Error: ${staleText([{ n: 3, removed: false }])}` });
    expect(staleText([{ n: 3, removed: false }])).toBe("Clip 3 changed since this card was made (edited by hand or removed). Nothing was changed: tell the user, and offer to ask again.");
    expect(await getClip(db, clip3.id)).toMatchObject({ format: "9:16", credit: "By hand", editVersion: 1 });
    // A removed clip is named by its card number too (the tool itself reports a deleted clip as not in this video).
    expect(staleText([{ n: 2, removed: true }])).toMatch(/^Clip 2 changed since this card was made \(edited by hand or removed\)/);
    await deleteClip(db, clip2.id, "user");
    expect(await apply(clip2.id, 2, { format: "16:9" })).toMatchObject({ ok: false, text: `Error: there is no clip ${clip2.id} in this video.` });
    expect(await getClip(db, clip2.id)).toBeNull();
  });

  it("update_clip counts as one change toward the cap of 3", async () => {
    const { s, clip1, clip2, clip3 } = await threeClips();
    const msg = await ask(s.id, "Trim all three, then make clip 1 16:9.");
    const llm = new FakeToolLLM([
      toolStep(
        call("trim_clip", { clipId: clip1.id, start: "00:01:05", end: "00:01:25" }),
        call("trim_clip", { clipId: clip2.id, start: "00:03:05", end: "00:03:25" }),
        call("trim_clip", { clipId: clip3.id, start: "00:05:05", end: "00:05:25" }),
      ),
      toolStep(call("update_clip", { clipId: clip1.id, format: "16:9" })),
      answer("Three trims made."),
    ]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(toolResults(llm.calls[2]!)[0]).toMatch(/^Error: .*confirm/i);
    expect(await approvals(s.id, msg.id)).toHaveLength(1);
    expect((await getClip(db, clip1.id))!.format).toBe("9:16");
  });

  it("two calls on the same clip in one card both apply (the second expects the first's new version)", async () => {
    const { s, clip1 } = await threeClips();
    const msg = await ask(s.id, "Trim clip 1 and make it 16:9.");
    const llm = new FakeToolLLM([
      toolStep(call("trim_clip", { clipId: clip1.id, start: "00:01:05", end: "00:01:25" }), call("update_clip", { clipId: clip1.id, format: "16:9" })),
      answer("Done."),
    ]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    const [trimmed, updated] = toolResults(llm.calls.at(-1)!);
    expect(trimmed).not.toContain("changed since");
    expect(updated).not.toContain("changed since");
    expect(await getClip(db, clip1.id)).toMatchObject({ format: "16:9", cropOffset: 0, startMs: expect.any(Number) });
    expect((await getClip(db, clip1.id))!.editVersion).toBe(2);
  });

  it("a card edited by hand since is refused as stale: update_clip changes nothing", async () => {
    const { s, clip3 } = await threeClips();
    const msg = await ask(s.id, "Make clip 3 16:9.");
    const llm = new FakeToolLLM([toolStep(call("update_clip", { clipId: clip3.id, format: "16:9" })), answer("Done.")]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    await updateClip(db, clip3.id, { credit: "By hand" }, "user");
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await getClip(db, clip3.id)).toMatchObject({ format: "9:16", credit: "By hand" });
    expect(toolResults(llm.calls.at(-1)!)[0]).toContain("Clip 3 changed since this card was made");
  });

  it("without any field, with a language the clip has, or with an unknown language it is an error to the model and asks nothing", async () => {
    const { s, clip1 } = await threeClips();
    await createTrack(db, clip1.id, "pt");
    const msg = await ask(s.id, "Change clip 1.");
    const llm = new FakeToolLLM([
      toolStep(
        call("update_clip", { clipId: clip1.id }),
        call("update_clip", { clipId: clip1.id, addSubtitles: "pt" }),
        call("update_clip", { clipId: clip1.id, addSubtitles: "xx-nope" }),
      ),
      answer("Can't."),
    ]);
    await runAsk({ ...depsFor(llm), send: sender().send }, msg.id);
    const [none, has, unknown] = toolResults(llm.calls[1]!);
    expect(none).toMatch(/^Error: .*at least one/);
    expect(has).toMatch(/^Error: .*already has/);
    expect(unknown).toMatch(/^Error: .*isn't offered/);
    expect(await approvals(s.id, msg.id)).toEqual([]);
    expect((await getAskMessage(db, msg.id))!.status).toBe("done");
  });

  it("a clip made from the analysis can't be renamed: the model reads why, nothing is asked", async () => {
    const { s, momentIds } = await seed();
    const clip = await createClip(db, { sessionId: s.id, ownerId: OWNER_ID, startMs: 0, endMs: 30_000, momentId: momentIds[0]!, actor: "user" });
    const msg = await ask(s.id, "Rename clip 1.");
    const llm = new FakeToolLLM([toolStep(call("update_clip", { clipId: clip.id, title: "Mine" })), answer("Can't.")]);
    await runAsk({ ...depsFor(llm), send: sender().send }, msg.id);
    expect(toolResults(llm.calls[1]!)[0]).toBe("Error: Clip 1's title comes from the analysis and can't be changed; only clips you or Ask made can be renamed.");
    expect(await approvals(s.id, msg.id)).toEqual([]);
  });

  it("a clip Ask made can be renamed", async () => {
    const { s, analysisId } = await seed();
    const msg = await ask(s.id, "Make a clip then rename it.");
    const llm = new FakeToolLLM([
      toolStep(call("propose_clip", { start: "00:01:01", end: "00:01:31", title: "Old" })),
      answer("Made."),
    ]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    await decide(deps, s.id, msg.id, { decision: "approve" });
    const [clip] = await listClips(db, OWNER_ID, s.id);
    const msg2 = await ask(s.id, "Rename it.");
    const llm2 = new FakeToolLLM([toolStep(call("update_clip", { clipId: clip!.id, title: "New" })), answer("Renamed.")]);
    const deps2 = { ...depsFor(llm2), send: sender().send };
    await runAsk(deps2, msg2.id);
    await decide(deps2, s.id, msg2.id, { decision: "approve" });
    const [moment] = await listPersonalMoments(db, OWNER_ID, analysisId);
    expect(moment!.title).toBe("New");
  });
});

describe("replace_clip", () => {
  const sender = () => {
    const sent: { queue: string; data: Record<string, string>; key: string }[] = [];
    return { sent, send: async (queue: string, data: Record<string, string>, key: string) => void sent.push({ queue, data, key }) };
  };
  async function threeClips() {
    const seeded = await seed();
    const mk = (startMs: number, endMs: number, momentId: string) =>
      createClip(db, { sessionId: seeded.s.id, ownerId: OWNER_ID, startMs, endMs, format: "9:16", momentId, actor: "user" });
    const clip1 = await mk(60_000, 90_000, seeded.momentIds[1]!);
    const clip2 = await mk(180_000, 210_000, seeded.momentIds[3]!);
    const clip3 = await mk(300_000, 330_000, seeded.momentIds[4]!);
    for (const id of [seeded.momentIds[1]!, seeded.momentIds[3]!, seeded.momentIds[4]!]) await db.execute(sql`insert into selections (owner_id, moment_id, status) values (${OWNER_ID}, ${id}, 'approved')`);
    await updateClip(db, clip2.id, { credit: "Agência", cropOffset: 0.2 }, "user");
    await createTrack(db, clip2.id, "pt");
    return { ...seeded, clip1, clip2, clip3 };
  }

  it("a merged clip's card says its moments go back to undecided", async () => {
    const { s, clip1, momentIds } = await threeClips();
    await db.execute(sql`update clips set merged_moment_ids = array[${momentIds[2]!}]::uuid[] where id = ${clip1.id}`);
    const msg = await ask(s.id, "Use another moment instead of clip 1.");
    const llm = new FakeToolLLM([toolStep(call("replace_clip", { clipId: clip1.id, start: "00:10:01", end: "00:10:31", title: "Another" })), answer("Done.")]);
    await runAsk({ ...depsFor(llm), send: sender().send }, msg.id);
    const [action] = await approvals(s.id, msg.id);
    expect((action!.payload as ToolApprovalPayload).calls[0]!.summary).toMatch(/; its moments go back to undecided on the Briefing$/);
  });

  it("instead of clip 2: replace_clip keeps three clips, and the card names clip 2", async () => {
    const { s, clip2, momentIds } = await threeClips();
    const msg = await ask(s.id, "Use another moment instead of clip 2.");
    const jobs = sender();
    const llm = new FakeToolLLM([
      toolStep(call("list_clips", {})),
      toolStep(call("replace_clip", { clipId: clip2.id, start: "00:10:01", end: "00:10:31", title: "A calmer answer" }, "rep")),
      answer("Done."),
    ]);
    const deps = { ...depsFor(llm), send: jobs.send };
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    const [card] = (action!.payload as ToolApprovalPayload).calls;
    expect(card).toMatchObject({ name: "replace_clip", clips: [{ id: clip2.id, n: 2 }], range: expect.any(Object) });
    expect(card!.summary).toMatch(/^Replace clip 2 \(.*'Moment 3'\) with .*'A calmer answer'; its moment goes back to undecided on the Briefing$/);
    expect(await getClip(db, clip2.id)).toMatchObject({ startMs: 180_000 }); // nothing before approval
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await listClips(db, OWNER_ID, s.id)).toHaveLength(3);
    const after = (await getClip(db, clip2.id))!;
    expect(after).toMatchObject({ id: clip2.id, format: "9:16", credit: "Agência", cropOffset: 0.2, momentId: expect.not.stringMatching(momentIds[3]!) });
    expect(after.startMs).toBeGreaterThanOrEqual(600_000 - 3000);
    const sel = await listSelections(db, OWNER_ID, s.id);
    expect(sel[momentIds[3]!]).toBeUndefined();
    expect(sel[after.momentId!]).toBe("approved");
    const [track] = await listTracks(db, clip2.id);
    expect(track).toMatchObject({ language: "pt", status: "preparing" });
    expect(jobs.sent.map((j) => j.queue).sort()).toEqual([QUEUES.checkMoment, QUEUES.prepareTrack].sort()); // no render
    expect(jobs.sent.find((j) => j.queue === QUEUES.checkMoment)!.data).toEqual({ momentId: after.momentId });
    expect(jobs.sent.find((j) => j.queue === QUEUES.prepareTrack)!.data).toEqual({ trackId: track!.id });
    const stored = await getAskMessage(db, msg.id);
    expect((stored!.toolCalls as AskToolCallRecord[]).find((c) => c.name === "replace_clip")).toMatchObject({ ok: true, clipId: clip2.id });
  });

  it("the card's Edit changes the new times and title", async () => {
    const { s, clip2 } = await threeClips();
    const msg = await ask(s.id, "Replace clip 2.");
    const llm = new FakeToolLLM([toolStep(call("replace_clip", { clipId: clip2.id, start: "00:10:01", end: "00:10:31", title: "First" }, "rep")), answer("Done.")]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    const [action] = await approvals(s.id, msg.id);
    const [card] = (action!.payload as ToolApprovalPayload).calls;
    await decide(deps, s.id, msg.id, { decision: "edit", edits: [{ id: card!.id, args: { start: "00:12:01", end: "00:12:31", title: "Edited" } }] } as ToolApprovalResolution);
    const after = (await getClip(db, clip2.id))!;
    const want = snapped(721_000, 751_000);
    expect(after).toMatchObject({ startMs: want.startMs, endMs: want.endMs });
    const row = await db.execute(sql`select title from moments where id = ${after.momentId}`);
    expect(row.rows[0]).toMatchObject({ title: "Edited" });
  });

  it("counts as one change toward the cap of 3, and a stale card changes nothing", async () => {
    const { s, clip2 } = await threeClips();
    const msg = await ask(s.id, "Replace clip 2.");
    const llm = new FakeToolLLM([toolStep(call("replace_clip", { clipId: clip2.id, start: "00:10:01", end: "00:10:31", title: "X" })), answer("Done.")]);
    const deps = { ...depsFor(llm), send: sender().send };
    await runAsk(deps, msg.id);
    await updateClip(db, clip2.id, { credit: "By hand" }, "user");
    await decide(deps, s.id, msg.id, { decision: "approve" });
    expect(await getClip(db, clip2.id)).toMatchObject({ startMs: 180_000, credit: "By hand" });
    expect(toolResults(llm.calls.at(-1)!)[0]).toContain("Clip 2 changed since this card was made");
  });
});

describe("ask_user", () => {
  const OPTIONS = ["Instagram / TikTok (9:16)", "X / YouTube (16:9)"];
  const calls = (m: { toolCalls: unknown }) => (Array.isArray(m.toolCalls) ? (m.toolCalls as AskToolCallRecord[]) : []);

  it("ask_user stored: one call ends the answer with the question and its options, unverified", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Make me a clip about rents.");
    const llm = new FakeToolLLM([toolStep(call("ask_user", { question: "Which platform?", options: OPTIONS }))]);
    await runAsk(depsFor(llm), msg.id);
    const done = (await getAskMessage(db, msg.id))!;
    expect(done).toMatchObject({ status: "done", text: "Which platform?" });
    expect(calls(done).find((c) => c.name === "ask_user")).toEqual({ name: "ask_user", args: { question: "Which platform?", options: OPTIONS }, result: "Which platform?", ok: true });
    expect(calls(done).some((c) => c.name === "verify_answer")).toBe(false);
    expect(llm.calls).toHaveLength(1); // no verify, no further turn
  });

  it("ask_user with another tool in the same turn is an error to the model", async () => {
    const { s } = await seed();
    const msg = await ask(s.id, "Topics?");
    const llm = new FakeToolLLM([toolStep(call("ask_user", { question: "Which?", options: OPTIONS }), call("list_topics", {})), answer("Not in the data.")]);
    await runAsk(depsFor(llm), msg.id);
    expect(toolResults(llm.calls.at(-1)!)[0]).toContain("ask_user ends your answer");
  });

  it.each([[["only one"]], [["a", "b", "c", "d", "e"]]])("ask_user with %j options is invalid arguments", async (options) => {
    const { s } = await seed();
    const msg = await ask(s.id, "Topics?");
    const llm = new FakeToolLLM([toolStep(call("ask_user", { question: "Which?", options })), answer("Not in the data.")]);
    await runAsk(depsFor(llm), msg.id);
    expect(toolResults(llm.calls.at(-1)!)[0]).toContain("Error: invalid arguments for ask_user");
  });
});
