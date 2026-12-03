import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => "/s/s1" }));
vi.mock("next/font/google", () => ({ Noto_Sans: () => ({ className: "", style: {}, variable: "" }) }));

import { ReadOnlyProvider, useReadOnly, type ReadOnlyState } from "./ReadOnly";
import { readOnlyFor, NOT_READ_ONLY } from "@/lib/readOnly";
import { TopicCard } from "./Briefing/TopicCard";
import type { RowContext } from "./Briefing/MomentRow";
import { PrepareList, type PrepareClipData } from "./Prepare/PrepareList";
import { ExportList, type ExportClipData } from "./ExportList";
import { AskDrawer } from "./Ask/AskDrawer";
import { SpeakerName } from "./Names/SpeakerName";
import { DocActions } from "./Briefing/DocActions";

const DEMO: ReadOnlyState = readOnlyFor({ status: "approved" }, "viewer");
const DEMO_TEXT = "This is a demo video. You can look around but not change it.";
const names = { persons: [], attributions: [] } as never;

const within = (value: ReadOnlyState, node: ReactNode) => renderToStaticMarkup(<ReadOnlyProvider value={value}>{node}</ReadOnlyProvider>);

/** Every `<button …>` opening tag whose content contains `text`. */
const buttonsWith = (html: string, text: string) => [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].filter((m) => m[2]!.includes(text)).map((m) => m[1]!);
const usable = (attrs: string) => !/\sdisabled=""/.test(attrs) && !/aria-disabled="true"/.test(attrs);

describe("readOnlyFor", () => {
  it("a viewer of someone else's public session reads the demo copy; an approved owner edits", () => {
    expect(DEMO).toEqual({ readOnly: true, reason: "demo", note: DEMO_TEXT });
    expect(readOnlyFor({ status: "pending" }, "viewer").reason).toBe("demo");
    expect(readOnlyFor({ status: "approved" }, "owner")).toEqual(NOT_READ_ONLY);
  });
  it("an owner whose account isn't approved can't change things: pending and paused say why", () => {
    expect(readOnlyFor({ status: "pending" }, "owner")).toEqual({ readOnly: true, reason: "pending", note: "Available once your account is approved." });
    expect(readOnlyFor({ status: "suspended" }, "owner")).toEqual({ readOnly: true, reason: "pending", note: "Your account is paused." });
  });
  it("outside a provider nothing is read only", () => {
    function Probe() {
      return <>{JSON.stringify(useReadOnly())}</>;
    }
    expect(renderToStaticMarkup(<Probe />)).toBe(JSON.stringify(NOT_READ_ONLY).replaceAll('"', "&quot;"));
  });
});

describe("Briefing document actions", () => {
  const tr = { readIn: "", current: undefined, translated: null, lang: undefined, pick: () => {}, retry: () => {} };
  const doc = <DocActions title="T" durationMs={60_000} language="en" briefing={null} topics={[]} moments={[]} tr={tr} />;
  it("the owner can copy, download the .md and share", () => {
    const html = renderToStaticMarkup(doc);
    for (const label of ["Copy text", "Download .md", "Share link"]) expect(buttonsWith(html, label)).toHaveLength(1);
  });
  it("a demo viewer can copy the text and the link but not download the .md", () => {
    const html = within(DEMO, doc);
    expect(buttonsWith(html, "Copy text")).toHaveLength(1);
    expect(buttonsWith(html, "Share link")).toHaveLength(1);
    expect(buttonsWith(html, "Download .md")).toHaveLength(0);
  });
  it("an owner whose account isn't approved keeps the .md download (their own session)", () => {
    expect(buttonsWith(within(readOnlyFor({ status: "pending" }, "owner"), doc), "Download .md")).toHaveLength(1);
  });
});

describe("Briefing topic card", () => {
  const moment = { id: "m1", title: "The budget row", granularity: "exchange", startMs: 0, endMs: 10_000, highlights: [], why: null, origin: "ai", ownerId: null, thumbKey: null } as never;
  const ctx: RowContext = {
    sessionId: "s1", language: "en", hasVideo: true, videoRemoved: false, playingId: null, flashId: null, excerpts: {}, names, voices: {}, sensitive: false,
    quoteSource: { title: "T", source: "upload", sourceUrl: null, sourceStartMs: null } as never, errors: {}, approvedIds: new Set(), views: [], onStatus: () => {}, onPlay: () => {},
  };
  const card = <TopicCard section={null} translated={null} trLang={undefined} views={[{ moment, status: "approved", children: [] }]} ctx={ctx} emptyNote={false} open onOpenChange={() => {}} />;

  it("Approve and Skip are usable for the owner", () => {
    const html = renderToStaticMarkup(card);
    expect(buttonsWith(html, "Skip").filter(usable)).toHaveLength(1);
  });
  it("read only: Approve and Skip are blocked and point at the reason; Play still works", () => {
    const html = within(DEMO, card);
    const status = [...buttonsWith(html, "Approve"), ...buttonsWith(html, "Skip")];
    expect(status.length).toBeGreaterThan(0);
    expect(status.filter(usable)).toEqual([]);
    expect(status.every((a) => a.includes('aria-describedby="read-only-note"'))).toBe(true);
    expect(buttonsWith(html, "").filter((a) => a.includes('aria-label="Play The budget row"') && usable(a))).toHaveLength(1);
  });
});

describe("Prepare", () => {
  const clip: PrepareClipData = {
    clip: {
      id: "c1", startMs: 1000, endMs: 11_000, format: "16:9", cropOffset: 0.5, subtitleStyle: "yellow", subtitlePosition: "bottom", subtitleHighlight: false,
      credit: "Channel", noCreditNeeded: false, warningsAck: false, protectedAck: false, midSentence: false, updatedAt: "2026-12-01T00:00:00.000Z",
    } as never,
    title: "The budget row",
    checks: null,
    momentRange: { startMs: 1000, endMs: 11_000 },
    tracks: [{ id: "t1", language: "en", status: "ready", cues: [], approved: true, burnStatus: "none", burnBuilt: false, error: null }],
    points: { starts: [], ends: [] },
    undo: { kind: "bounds" },
    voices: [],
    speakerWords: [],
    thumbUrl: null,
    dismissed: false,
    mergedCount: 1,
    madeByAsk: false,
  };
  const second: PrepareClipData = { ...clip, clip: { ...clip.clip, id: "c2", startMs: 11_000, endMs: 20_000 }, tracks: [] };
  const list = (
    <PrepareList
      session={{ id: "s1", title: "A video", language: "en", durationMs: 60_000, hasVideo: true, videoRemoved: false, profile: "interview", goal: "Three clips" }}
      defaultCredit=""
      names={names}
      whoRows={[]}
      clips={[clip, second]}
    />
  );

  it("the owner gets Ask, trim fields, Undo, merge and subtitle files", () => {
    const html = renderToStaticMarkup(list);
    expect(html).toContain('aria-keyshortcuts="/"');
    expect(html.match(/<input id="start-c1"[^>]*>/)?.[0]).not.toContain('disabled=""');
    expect(html).toContain("Merge clips");
    expect(html).toContain(".srt");
    expect(html).not.toContain(DEMO_TEXT);
  });
  it("read only: the demo banner, no Ask, no Undo, no merge, no For all clips, no subtitle files; trim, credit and format blocked", () => {
    const html = within(DEMO, list);
    expect(html).toContain(DEMO_TEXT);
    expect(html).not.toContain('aria-keyshortcuts="/"');
    expect(html).not.toContain("Merge clips");
    expect(html).not.toContain(".srt");
    expect(html).not.toContain("For all clips");
    expect(buttonsWith(html, "Undo")).toEqual([]);
    expect(html.match(/<input id="start-c1"[^>]*>/)?.[0]).toContain('disabled=""');
    expect(html.match(/<input id="credit-c1"[^>]*>/)?.[0]).toContain('disabled=""');
    expect(buttonsWith(html, "9:16").filter(usable)).toEqual([]);
    expect(buttonsWith(html, "Change look")).toEqual([]);
    // Review opens the lines read only; the clip can still be played.
    expect(buttonsWith(html, "Review").filter(usable)).toHaveLength(1);
    expect(buttonsWith(html, "Play").filter(usable).length).toBeGreaterThan(0);
  });
});

describe("Export", () => {
  const row = {
    clipId: "c1", renderStatus: "done", mp4: "/api/files/s1/clips/c1.mp4?download=1", audio: "/api/files/s1/clips/c1.m4a?download=1", audioMissing: false, renderOutOfDate: false,
    languages: [], watch: { mp4: "/api/files/s1/clips/c1.mp4", tracks: [], burned: [] },
  } as never;
  const data: ExportClipData = { id: "c1", title: "The budget row", startMs: 0, endMs: 10_000, failing: [], dismissed: false, voices: [], row };
  const list = (
    <ExportList
      session={{ id: "s1", title: "A video", language: "en", videoRemoved: false, sensitive: false, hasVideo: true }}
      names={names}
      whoRows={[]}
      unconfirmed={{ voices: 0, clips: 0, blocking: {} }}
      profile="interview"
      clips={[data]}
    />
  );

  it("the owner gets Make the videos, Download all and the files", () => {
    const html = renderToStaticMarkup(list);
    expect(html).toContain("Make the videos");
    expect(html).toContain("Download all");
    expect(html).toContain("c1.mp4?download=1");
  });
  it("read only: the demo banner and no Make the videos, Download all, file links or Watch", () => {
    const html = within(DEMO, list);
    expect(html).toContain(DEMO_TEXT);
    expect(html).not.toContain("Make the videos");
    expect(html).not.toContain("Download all");
    expect(html).not.toContain("/clips/c1");
    expect(buttonsWith(html, "Watch")).toEqual([]);
    expect(html).toContain("Only the video&#x27;s owner can download its clips.");
  });
  it("an owner whose account isn't approved keeps their own files but can't make videos", () => {
    const html = within(readOnlyFor({ status: "suspended" }, "owner"), list);
    expect(html).toContain("Your account is paused.");
    expect(html).not.toContain("Make the videos");
    expect(html).toContain("c1.mp4?download=1");
  });
});

describe("Ask and names", () => {
  it("the Ask drawer (and its / shortcut) isn't there when read only", () => {
    const drawer = <AskDrawer sessionId="s1" language="en" hasVideo videoRemoved={false} examples={[]} open={false} onOpenChange={() => {}} />;
    expect(renderToStaticMarkup(drawer)).toContain('aria-keyshortcuts="/"');
    expect(within(DEMO, drawer)).toBe("");
  });
  it("a speaker's name is plain text, not the name editor, when read only", () => {
    const name = <SpeakerName speakerId="A" atMs={0} names={names} sensitive={false} sessionId="s1" />;
    expect(renderToStaticMarkup(name)).toContain("<button");
    expect(within(DEMO, name)).not.toContain("<button");
    expect(within(DEMO, name)).toContain("Speaker A");
  });
});
