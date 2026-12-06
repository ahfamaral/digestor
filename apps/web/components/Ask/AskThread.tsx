"use client";

import { MediaPlayer } from "@/components/MediaPlayer";
import Link from "next/link";
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { formatTimestamp, type AskAction, type AskMessageWithActions, type AskToolCallRecord, type SelectionStatus, type ToolApprovalResolution } from "@digestor/core";
import { ChevronRightIcon, MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  askUserPrompt, asToolCalls, awaitsApproval, clipLinks, formatToolCall, isChange, packageOutcome, parseApprovalPayload, isStalePending, isWorkingOn, stoppedSince, askPollMs, linkifyTimestamps, parseBulkPayload, planSelectionUndo, sourceLines, verifyResult, type VerifyState,
} from "@/lib/askText";
import { ApprovalCard } from "./ApprovalCard";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { creditLeftText } from "@/lib/cost";
import { errorMessage } from "@/lib/http";
import { t } from "@/lib/i18n";
import { VideoRemovedText } from "@/components/RetentionDays";
import { useCreditLeft } from "@/lib/useCreditLeft";
import { creditChanged } from "@/lib/creditEvents";
import { Busy, Spinner } from "@/components/ui/spinner";

const MAX_QUESTION = 500;
/** The counter appears this close to the limit. */
const COUNTER_FROM = 400;
const CHIP = "inline-flex h-6 items-center rounded-md border border-border bg-white px-2 text-xs font-medium outline-none hover:bg-hover active:bg-pressed focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed disabled:opacity-50";


export type AskThreadMessage = Omit<AskMessageWithActions, "createdAt" | "updatedAt" | "archivedAt"> & { createdAt: string; updatedAt?: string; archivedAt?: string | null };
type Message = AskThreadMessage;
/** A decision on a card: confirm/dismiss a bulk selection, or approve/edit/reject an Ask change. */
type Decision = { decision: "confirm" | "dismiss" } | ToolApprovalResolution;

export interface AskThreadProps {
  sessionId: string;
  /** Spoken language of the video: answers quote it, so they carry `lang`. */
  language: string | null;
  hasVideo: boolean;
  videoRemoved: boolean;
  /** Example questions for the empty thread (from the session's topics and names); a click fills the input. */
  examples: string[];
  /** The frame is showing the thread: it loads on becoming active and polls while an answer is being worked on. */
  active: boolean;
  /** Messages to show before the first load (tests, or a frame that already has them). */
  initialMessages?: AskThreadMessage[];
  /** The question box, for a frame that focuses it when it opens. */
  inputRef?: React.Ref<HTMLTextAreaElement>;
  /** Where the frame wants the "New conversation" button (its header); without one it sits above the messages. */
  headerSlot?: HTMLElement | null;
}

/**
 * The Ask conversation: the preview player, the messages with their chips and cards, and the question box. Answers
 * come from stored data, with `[hh:mm:ss]` links that play in the thread's own preview player. Tool calls show as
 * chips; changes can be undone and bulk ones wait for a click. A clarifying question shows its options as quick replies
 * (only on the latest answer). Before Ask changes a clip or selection, its answer pauses on an approval card.
 */
/** The verify chip's state in words. */
function verifyLine(v: VerifyState): string {
  if (v.kind === "ok") return t("ask.verify.ok");
  if (v.kind === "failed") return t("ask.verify.failed");
  if (v.kind === "unconfirmed") return v.n === 1 ? t("ask.verify.unconfirmedOne") : t("ask.verify.unconfirmed", { n: v.n });
  return v.n === 1 ? t("ask.verify.uncheckedOne") : t("ask.verify.unchecked", { n: v.n });
}

export function AskThread({ sessionId, language, hasVideo, videoRemoved, examples, active, initialMessages, inputRef: outerInputRef, headerSlot }: AskThreadProps) {
  const router = useRouter();
  const lang = language ?? undefined;
  const listEnd = useRef<HTMLDivElement>(null);
  const ownInput = useRef<HTMLTextAreaElement | null>(null);
  // Hands the question box to the frame's ref (function or object) without writing to a prop.
  useImperativeHandle(outerInputRef, () => ownInput.current as HTMLTextAreaElement);
  const [messages, setMessages] = useState<Message[]>(initialMessages ?? []);
  const [loadError, setLoadError] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const credit = useCreditLeft(active);
  const [sendError, setSendError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ ms: number; n: number } | null>(null);
  /** Client-side only: chips whose change was undone, by `<messageId>:<index>`. */
  const [undone, setUndone] = useState<Set<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  /** "New conversation": the confirm is open; the earlier conversations are shown; what happened, for screen readers. */
  const [confirmNew, setConfirmNew] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** The greyed button was pressed (touch has no hover): its reason shows under it too. */
  const [blockedNote, setBlockedNote] = useState(false);
  /** Answers being worked on at the last load: one that stopped since may have changed clips or selections, so the page refreshes. */
  const working = useRef<Set<string>>(new Set());

  const load = useCallback(async (quiet: boolean) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/ask`);
      if (!res.ok) throw new Error("load");
      const body = (await res.json()) as { messages: Message[] };
      // Done, failed, or paused on a further approval card: whatever it changed before stopping is in the database now.
      const { finished, working: stillWorking } = stoppedSince(working.current, body.messages);
      working.current = stillWorking;
      if (finished) router.refresh();
      setMessages(body.messages);
      setNow(Date.now());
      setLoadError(false);
    } catch {
      if (!quiet) setLoadError(true);
    }
  }, [sessionId, router]);

  // Loads the conversation whenever the frame shows the thread. It runs from a callback after the effect, never
  // inside it: the load sets state once the fetch answers.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) return load(false);
    });
    return () => {
      cancelled = true;
    };
  }, [active, load]);

  // "Taking too long" counts from the last status change: an answer resumed after an approval is fresh again.
  const isWaiting = (m: Message) => m.role === "assistant" && isWorkingOn(m) && !isStalePending(m.updatedAt ?? m.createdAt, now);
  // The current conversation; ones ended with "New conversation" are read only, under "Earlier conversations".
  const current = messages.filter((m) => !m.archivedAt);
  const earlier = archivedConversations(messages);
  const hasPending = current.some(isWaiting);
  // An answer still open or a card still waiting for a click: finish it before starting over (the server refuses too).
  const conversationOpen = current.some((m) => isWorkingOn(m) || awaitsApproval(m) || m.actions.some((a) => a.status === "pending"));
  // A slow answer keeps being polled (slowly), so it still shows up when the worker finishes it.
  const pollMs = askPollMs(messages.filter((m) => m.role === "assistant" && isWorkingOn(m)).map((m) => m.updatedAt ?? m.createdAt), now);
  useEffect(() => {
    if (!active || pollMs === null) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      void load(true);
    }, pollMs);
    return () => clearInterval(timer);
  }, [active, pollMs, load]);

  useEffect(() => {
    listEnd.current?.scrollIntoView({ block: "end" });
  }, [current.length, hasPending]);

  /** Archives the conversation (throws for the confirm to show), then starts empty with the cursor in the question box. */
  async function startNew() {
    const res = await fetch(`/api/sessions/${sessionId}/ask/archive`, { method: "POST" });
    if (!res.ok) {
      const message = await errorMessage(res, t("ask.sendFailed"));
      if (res.status === 409) await load(true);
      throw new Error(message);
    }
    await load(true);
    setShowEarlier(false);
    setPreview(null);
    setNotice(t("ask.newConversationDone"));
    ownInput.current?.focus();
  }

  function setBusyKey(key: string, on: boolean) {
    setBusy((b) => {
      const next = new Set(b);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }
  function setError(key: string, message: string | null) {
    setErrors((e) => {
      if (message) return { ...e, [key]: message };
      const rest = { ...e };
      delete rest[key];
      return rest;
    });
  }

  async function send(e?: React.FormEvent, reply?: string) {
    e?.preventDefault();
    const question = (reply ?? text).trim();
    if (sending || question.length === 0 || question.length > MAX_QUESTION) return;
    setSending(true);
    setSendError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question }),
      });
      if (!res.ok) throw new Error(await errorMessage(res, t("ask.sendFailed")));
      const body = (await res.json()) as { question: Omit<Message, "actions">; answer: Omit<Message, "actions"> };
      setMessages((m) => [...m, { ...body.question, actions: [] }, { ...body.answer, actions: [] }]);
      if (reply === undefined) setText("");
    } catch (err) {
      setSendError(err instanceof Error && err.message ? err.message : t("ask.sendFailed"));
    } finally {
      setSending(false);
      credit.refresh();
    }
  }

  async function undo(key: string, call: AskToolCallRecord) {
    setBusyKey(key, true);
    setError(key, null);
    try {
      const clipIds = call.clipIds ?? (call.clipId ? [call.clipId] : []);
      if (clipIds.length > 0) {
        // A package undoes clip by clip; a clip already undone or changed since is reported, the rest still go.
        let failed: string | null = null;
        for (const clipId of clipIds) {
          const res = await fetch(`/api/clips/${clipId}/undo`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ifActor: "ask" }),
          });
          if (!res.ok) failed ??= await errorMessage(res, t("ask.undoFailed"));
        }
        if (failed) throw new Error(failed);
      } else {
        // Only moments still at what the tool call set; anything the user changed since is left alone.
        const res = await fetch(`/api/sessions/${sessionId}/selections`);
        if (!res.ok) throw new Error(await errorMessage(res, t("ask.undoFailed")));
        const current = ((await res.json()) as { selections: Record<string, SelectionStatus> }).selections;
        const { restore, skipped } = planSelectionUndo(call, current);
        if (Object.keys(restore).length === 0) throw new Error(t("ask.undoNothing"));
        for (const [momentId, previous] of Object.entries(restore)) {
          const res = await fetch(`/api/moments/${momentId}/selection`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: previous }),
          });
          if (!res.ok) throw new Error(await errorMessage(res, t("ask.undoFailed")));
        }
        if (skipped > 0) setError(key, t("ask.undoPartial"));
      }
      setUndone((u) => new Set(u).add(key));
      router.refresh();
    } catch (err) {
      setError(key, err instanceof Error && err.message ? err.message : t("ask.undoFailed"));
    } finally {
      setBusyKey(key, false);
    }
  }

  async function decide(action: AskAction, body: Decision) {
    const key = `action:${action.id}`;
    const fallback = action.kind === "tool_approval" ? t("ask.approval.failed") : t("ask.bulkFailed");
    setBusyKey(key, true);
    setError(key, null);
    try {
      const res = await fetch(`/api/ask-actions/${action.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const message = await errorMessage(res, fallback);
        if (res.status === 409) await load(true);
        throw new Error(message);
      }
      await load(true);
      creditChanged(); // an approved card may queue paid translations
      if (body.decision === "confirm") router.refresh();
    } catch (err) {
      setError(key, err instanceof Error && err.message ? err.message : fallback);
    } finally {
      setBusyKey(key, false);
    }
  }

  const count = text.length;
  const tooLong = count > MAX_QUESTION;
  const canSend = !sending && text.trim().length > 0 && !tooLong;
  const previewSrc = preview ? `/api/files/${sessionId}/proxy.mp4#t=${(preview.ms / 1000).toFixed(1)}` : null;
  const previewLabel = preview ? t("ask.previewLabel", { time: formatTimestamp(preview.ms) }) : "";
  const lastId = current.at(-1)?.id;
  const label = (
    <>
      <MessageSquarePlus aria-hidden />
      {t("ask.newConversation")}
    </>
  );
  // Blocked: still focusable and hoverable (a disabled button gets neither), so the balloon can say why; a press shows
  // the reason under the button as well, for touch screens.
  const newButton = current.length > 0 && (conversationOpen ? (
    <div className="mt-2 grid justify-items-start gap-1">
      <Tooltip>
        <TooltipTrigger
          delay={0}
          render={
            <Button
              type="button"
              size="xs"
              variant="outline"
              aria-disabled="true"
              aria-describedby="ask-new-blocked"
              onClick={() => setBlockedNote(true)}
              className="cursor-not-allowed opacity-50"
            />
          }
        >
          {label}
        </TooltipTrigger>
        <TooltipContent side="bottom" align="start">{t("ask.newConversationBusy")}</TooltipContent>
      </Tooltip>
      <p id="ask-new-blocked" className={blockedNote ? "text-xs text-muted-foreground" : "sr-only"}>
        {t("ask.newConversationBusy")}
      </p>
    </div>
  ) : (
    <Button type="button" size="xs" variant="outline" onClick={() => setConfirmNew(true)} className="mt-2">
      {label}
    </Button>
  ));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
    {newButton && (headerSlot ? createPortal(newButton, headerSlot) : <div className="border-b border-border px-4 pb-2">{newButton}</div>)}
    {confirmNew && (
      <ConfirmDialog
        open
        onOpenChange={(open) => !open && setConfirmNew(false)}
        title={t("ask.newConversationTitle")}
        description={t("ask.newConversationDescription")}
        actionLabel={t("ask.newConversationAction")}
        busyLabel={t("ask.newConversationStarting")}
        onConfirm={startNew}
      />
    )}
    <p role="status" className="sr-only">
      {notice}
    </p>
    {preview && (
      <div className="border-b border-border bg-stone-50 px-4 py-2">
        <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{previewLabel}</span>
          <button type="button" className="underline underline-offset-2 outline-none hover:text-foreground hover:decoration-2 focus-visible:ring-2 focus-visible:ring-brand" onClick={() => setPreview(null)}>
            {t("ask.previewClose")}
          </button>
        </div>
        {hasVideo ? (
          <MediaPlayer key={preview.n} kind="video" autoPlay src={previewSrc ?? undefined} label={previewLabel} className="mx-auto aspect-video max-h-40 w-full rounded-lg bg-black" />
        ) : (
          <MediaPlayer key={preview.n} kind="audio" autoPlay src={previewSrc ?? undefined} label={previewLabel} className="w-full" />
        )}
      </div>
    )}

    {videoRemoved && (
      <p id="ask-video-removed" role="status" className="border-b border-border bg-stone-100 px-4 py-2 text-xs text-stone-800">
        <VideoRemovedText />
      </p>
    )}

    <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-3">
      {loadError && (
        <p role="alert" className="mb-2 text-xs text-red-700">
          {t("ask.loadFailed")}
        </p>
      )}
      {earlier.length > 0 && (
        <div className="mb-3 border-b border-border pb-3">
          <button
            type="button"
            aria-expanded={showEarlier}
            onClick={() => setShowEarlier((v) => !v)}
            className="inline-flex min-h-8 items-center gap-1 rounded text-xs text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand"
          >
            <ChevronRightIcon aria-hidden className={`size-3.5 transition-transform motion-reduce:transition-none ${showEarlier ? "rotate-90" : ""}`} />
            {showEarlier ? t("ask.earlierHide") : t("ask.earlier", { n: earlier.length })}
          </button>
          {showEarlier && (
            <div className="mt-2 grid gap-4">
              <p className="text-xs text-muted-foreground">{t("ask.earlierReadOnly")}</p>
              {earlier.map((c) => (
                <section key={c.archivedAt} aria-label={t("ask.earlierHeading", { date: endedAt(c.archivedAt) })} className="grid gap-2">
                  <h3 className="text-xs font-semibold text-muted-foreground">{t("ask.earlierHeading", { date: endedAt(c.archivedAt) })}</h3>
                  <ol className="grid gap-3 opacity-90">
                    {c.messages.map((m) => (
                      <MessageItem
                        key={m.id}
                        message={m}
                        sessionId={sessionId}
                        lang={lang}
                        videoRemoved={videoRemoved}
                        stale={false}
                        undone={undone}
                        busy={busy}
                        errors={errors}
                        onTime={(ms) => setPreview((p) => ({ ms, n: (p?.n ?? 0) + 1 }))}
                        onUndo={undo}
                        onDecide={decide}
                        latest={false}
                        sending={sending}
                        onReply={() => {}}
                        readOnly
                      />
                    ))}
                  </ol>
                </section>
              ))}
            </div>
          )}
        </div>
      )}
      {current.length === 0 && !loadError && (
        <div>
          <p className="text-sm text-muted-foreground">{t("ask.empty")}</p>
          <p id="ask-example-hint" className="sr-only">
            {t("ask.exampleHint")}
          </p>
          {/* Fills the input, never sends: the question is a paid call, so the journalist sends it. */}
          <ul className="mt-2 grid gap-1.5">
            {examples.map((q) => (
              <li key={q}>
                <button
                  type="button"
                  aria-describedby="ask-example-hint"
                  onClick={() => {
                    setText(q);
                    ownInput.current?.focus();
                  }}
                  className="w-full rounded-md border border-border bg-white px-2.5 py-1.5 text-left text-sm break-words text-foreground outline-none hover:bg-hover active:bg-pressed focus-visible:ring-2 focus-visible:ring-brand"
                >
                  {q}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ol aria-live="polite" aria-relevant="additions" className="grid gap-3">
        {current.map((m) => (
          <MessageItem
            key={m.id}
            message={m}
            sessionId={sessionId}
            lang={lang}
            videoRemoved={videoRemoved}
            stale={isWorkingOn(m) && !isWaiting(m)}
            undone={undone}
            busy={busy}
            errors={errors}
            onTime={(ms) => setPreview((p) => ({ ms, n: (p?.n ?? 0) + 1 }))}
            onUndo={undo}
            onDecide={decide}
            latest={m.id === lastId}
            sending={sending}
            onReply={(option) => void send(undefined, option)}
          />
        ))}
      </ol>
      <div ref={listEnd} />
    </div>

    <form onSubmit={send} className="border-t border-border bg-white p-3">
      <label htmlFor="ask-input" className="sr-only">
        {t("ask.inputLabel")}
      </label>
      <Textarea
        ref={ownInput}
        id="ask-input"
        maxLength={MAX_QUESTION}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={t("ask.placeholder")}
        aria-invalid={tooLong}
        aria-describedby="ask-hint ask-description"
        rows={2}
        className="max-h-32 min-h-16 resize-none bg-white"
      />
      <div className="mt-2 flex items-center justify-between gap-2">
        <p id="ask-hint" className="min-h-4 min-w-0 text-xs text-muted-foreground">
          {count >= COUNTER_FROM ? (
            <span className={tooLong ? "font-semibold text-red-700" : undefined}>{t("ask.counter", { n: count, max: MAX_QUESTION })}</span>
          ) : (
            // The pay hint: each question is a paid AI call (an estimate; rates in core cost.ts), and the credit left (not for admins).
            credit.creditUsd === null ? t("cost.askQuestion") : `${t("cost.askQuestion")} ${creditLeftText(credit.creditUsd)}`
          )}
        </p>
        <Button type="submit" size="sm" disabled={!canSend} className="bg-brand text-white hover:brightness-90 active:brightness-[0.82]">
          <Busy busy={sending}>{sending ? t("ask.sending") : t("ask.send")}</Busy>
        </Button>
      </div>
      {sendError && (
        <p role="alert" className="mt-1 text-xs text-red-700">
          {sendError}
        </p>
      )}
    </form>
    </div>
  );
}

function MessageItem({
  message, sessionId, lang, videoRemoved, stale, undone, busy, errors, onTime, onUndo, onDecide, latest, sending, onReply, readOnly = false,
}: {
  /** A message of an earlier conversation: shown, never acted on (no Undo; its cards are all decided). */
  readOnly?: boolean;
  /** The newest message of the thread: only its quick replies are buttons. */
  latest: boolean;
  sending: boolean;
  onReply: (option: string) => void;
  message: Message;
  sessionId: string;
  lang: string | undefined;
  videoRemoved: boolean;
  stale: boolean;
  undone: Set<string>;
  busy: Set<string>;
  errors: Record<string, string>;
  onTime: (ms: number) => void;
  onUndo: (key: string, call: AskToolCallRecord) => void;
  onDecide: (action: AskAction, body: Decision) => void;
}) {
  if (message.role === "user") {
    return (
      <li className="ml-6 rounded-xl bg-primary px-3 py-2 text-sm text-primary-foreground">
        <span className="sr-only">{t("ask.you")}: </span>
        <p lang={lang} dir="auto" className="whitespace-pre-wrap break-words">
          {message.text}
        </p>
      </li>
    );
  }
  const calls = asToolCalls(message.toolCalls);
  // Calls that changed something keep their Undo; everything else a call looked at goes under "Sources".
  const changes = calls.flatMap((call, i) => (isChange(call) ? [{ call, key: `${message.id}:${i}` }] : []));
  const sources = calls.flatMap(sourceLines);
  // The n-th package card of the answer goes with its n-th make_clip_package record.
  const packageCards = message.actions.filter((a) => a.kind === "tool_approval" && parseApprovalPayload(a.payload)?.calls.some((c) => c.package));
  const verified = message.status === "done" ? verifyResult(calls) : null;
  const asked = message.status === "done" ? askUserPrompt(calls) : null;
  return (
    <li className="mr-2 grid gap-2 rounded-xl border border-border bg-white px-3 py-2 text-sm">
      <span className="sr-only">{t("ask.answer")}: </span>
      {isWorkingOn(message) && !stale && <p className="inline-flex items-center gap-1.5 text-muted-foreground"><Spinner />{t("ask.thinking")}</p>}
      {awaitsApproval(message) && <p className="text-muted-foreground">{t("ask.approval.waiting")}</p>}
      {isWorkingOn(message) && stale && (
        <p role="status" className="text-muted-foreground">
          {t("ask.tooSlow")}
        </p>
      )}
      {message.status === "failed" && (
        <p role="alert" className="break-words text-red-700">
          {message.text}
        </p>
      )}
      {message.status === "done" && (
        <p lang={lang} dir="auto" className="whitespace-pre-wrap break-words">
          {linkifyTimestamps(message.text).map((part, i) =>
            part.kind === "text" ? (
              part.value
            ) : (
              <button
                key={i}
                type="button"
                disabled={videoRemoved}
                aria-describedby={videoRemoved ? "ask-video-removed" : undefined}
                aria-label={t("ask.playLabel", { label: part.label, time: formatTimestamp(part.ms) })}
                onClick={() => onTime(part.ms)}
                dir="ltr"
                className="rounded bg-stone-100 px-1 font-mono text-xs font-medium text-foreground underline decoration-dotted underline-offset-2 outline-none hover:bg-stone-200 focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed disabled:opacity-50"
              >
                {part.label}
              </button>
            ),
          )}
        </p>
      )}
      {asked &&
        (latest ? (
          <div role="group" aria-label={t("ask.quickReplies")} className="flex flex-wrap gap-1.5">
            {asked.options.map((option) => (
              <Button key={option} type="button" size="sm" variant="outline" disabled={sending} onClick={() => onReply(option)} className="h-auto min-h-8 whitespace-normal text-left break-words">
                {option}
              </Button>
            ))}
          </div>
        ) : (
          <ul className="grid gap-0.5 text-xs text-muted-foreground">
            {asked.options.map((option) => (
              <li key={option} className="break-words">{option}</li>
            ))}
          </ul>
        ))}
      {verified && <p className="text-xs text-muted-foreground">{verifyLine(verified)}</p>}
      {changes.length > 0 && (
        <ul className="grid gap-1.5" aria-label={t("ask.toolCall")}>
          {changes.map(({ call, key }) => {
            const label = formatToolCall(call);
            return (
              <li key={key} className="grid gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {readOnly ? null : undone.has(key) ? (
                    <span className="text-xs text-muted-foreground">{t("ask.undone")}</span>
                  ) : (
                    <button type="button" className={CHIP} disabled={busy.has(key)} aria-label={t("ask.undoLabel", { call: label })} onClick={() => onUndo(key, call)}>
                      <Busy busy={busy.has(key)}>{busy.has(key) ? t("ask.undoing") : t("ask.undo")}</Busy>
                    </button>
                  )}
                  {!undone.has(key) && clipLinks(call).map((link, _i, all) => (
                    <Link
                      key={link.clipId}
                      href={`/s/${sessionId}/prepare#clip-${link.clipId}`}
                      className="text-xs underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand"
                    >
                      {all.length > 1 && link.title ? t("ask.openClipInPrepare", { title: link.title }) : t("ask.openInPrepare")}
                    </Link>
                  ))}
                </div>
                {/* call.result is the tool's note to the model (ids, "the user"): never shown. */}
                {errors[key] && (
                  <p role="alert" className="text-xs text-red-700">
                    {errors[key]}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {sources.length > 0 && (
        <details className="group text-xs text-muted-foreground">
          <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand">
            <ChevronRightIcon aria-hidden className="size-3.5 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
            {t("ask.sources", { n: sources.length })}
          </summary>
          <ul aria-label={t("ask.sourcesLabel")} className="mt-1 grid gap-0.5 pl-4">
            {sources.map((line, i) => (
              <li key={i} lang={line.kind === "transcript" || line.kind === "speech" ? undefined : lang} dir={line.kind === "transcript" || line.kind === "speech" ? undefined : "auto"} className="break-words">
                {t(`ask.source.${line.kind}`, { text: line.text })}
              </li>
            ))}
          </ul>
        </details>
      )}
      {message.actions.map((action) =>
        action.kind === "tool_approval" ? (
          <ApprovalCard
            key={action.id}
            action={action}
            outcome={packageCards.includes(action) ? packageOutcome(calls, packageCards.indexOf(action)) : null}
            sessionId={sessionId}
            lang={lang}
            busy={busy.has(`action:${action.id}`)}
            error={errors[`action:${action.id}`]}
            videoRemoved={videoRemoved}
            onDecide={onDecide}
          />
        ) : (
          <ActionItem key={action.id} action={action} busy={busy.has(`action:${action.id}`)} error={errors[`action:${action.id}`]} onDecide={onDecide} />
        ),
      )}
    </li>
  );
}

function ActionItem({
  action, busy, error, onDecide,
}: {
  action: AskAction;
  busy: boolean;
  error: string | undefined;
  onDecide: (action: AskAction, body: Decision) => void;
}) {
  const payload = parseBulkPayload(action.payload);
  if (action.kind !== "bulk_selection" || !payload) return null;
  const n = payload.momentIds.length;
  const summary = payload.status
    ? n === 1
      ? t("ask.bulkSetOne", { status: t(`ask.bulkStatus.${payload.status}`) })
      : t("ask.bulkSet", { n, status: t(`ask.bulkStatus.${payload.status}`) })
    : n === 1
      ? t("ask.bulkClearOne")
      : t("ask.bulkClear", { n });
  return (
    <div className="grid gap-1.5 rounded-lg border border-border bg-stone-50 p-2">
      <p className="text-xs">{summary}</p>
      {action.status === "pending" ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={() => onDecide(action, { decision: "confirm" })}>
            <Busy busy={busy}>{busy ? t("ask.bulkApplying") : n === 1 ? t("ask.bulkApplyOne") : t("ask.bulkApply", { n })}</Busy>
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onDecide(action, { decision: "dismiss" })}>
            {t("ask.bulkDismiss")}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{action.status === "confirmed" ? t("ask.bulkApplied") : t("ask.bulkDismissed")}</p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}

/** Conversations ended with "New conversation", oldest first, each with its messages (one archive time each). */
export function archivedConversations<M extends { archivedAt?: string | Date | null }>(messages: M[]): { archivedAt: string; messages: M[] }[] {
  const groups = new Map<string, M[]>();
  for (const m of messages) {
    if (!m.archivedAt) continue;
    const key = new Date(m.archivedAt).toISOString();
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([archivedAt, msgs]) => ({ archivedAt, messages: msgs }));
}

/** "23 Nov, 16:10" in the reader's own time zone (only rendered after a click, so never on the server). */
const endedAt = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
