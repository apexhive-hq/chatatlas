import { DEFAULT_CHAPTER_TIME_GAP_MS } from './constants.js';
import { redactText } from './redact.js';
import { extractStructuralAnchors, tokenizeToArray, topKeywords } from './tokenize.js';
import type {
  ChapterHit,
  ChapterInput,
  ChapterTransitionKind,
  OmittedInterval,
  SessionInput,
  StitchedGroup,
  StitchedSegment,
  StitchedTimeline,
  TurnInput,
} from './types.js';

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function buildChapterFromTurns(
  turns: TurnInput[],
  chapterIndex: number,
  sessionTitle: string,
  transition?: {
    transitionKind: ChapterTransitionKind;
    revisitsChapterIndex?: number;
    transitionCue?: string;
  },
): ChapterInput {
  const firstUser = turns.find((t) => t.role === 'user');
  const headlineSource = firstUser?.content ?? turns[0]?.content ?? sessionTitle;
  const cleanTitle = redactText(headlineSource).text.replace(/\s+/g, ' ').trim().slice(0, 72);

  const combinedRaw = turns.map((t) => t.content).join('\n');
  const { text: redactedCombined } = redactText(combinedRaw);
  const keywords = topKeywords(redactedCombined, 12);

  const fileRefSet = new Set<string>();
  for (const t of turns) {
    for (const ref of t.fileRefs ?? extractStructuralAnchors(t.content).fileRefs) {
      fileRefSet.add(ref);
    }
  }

  const summarySource = turns
    .map((t) => `${t.role}: ${redactText(t.content).text.replace(/\s+/g, ' ')}`)
    .join(' | ');
  const summary = summarySource.slice(0, 240);

  return {
    chapterIndex,
    startTurn: turns[0]?.turnIndex ?? 0,
    endTurn: turns[turns.length - 1]?.turnIndex ?? 0,
    title: cleanTitle || `Chapter ${chapterIndex + 1}`,
    summary,
    keywords,
    fileRefs: [...fileRefSet].slice(0, 20),
    startedAt: turns[0]?.timestamp ?? new Date(0).toISOString(),
    updatedAt: turns[turns.length - 1]?.timestamp ?? turns[0]?.timestamp ?? new Date(0).toISOString(),
    searchBody: redactedCombined,
    transitionKind: transition?.transitionKind ?? 'start',
    ...(transition?.revisitsChapterIndex !== undefined
      ? { revisitsChapterIndex: transition.revisitsChapterIndex }
      : {}),
    ...(transition?.transitionCue !== undefined ? { transitionCue: transition.transitionCue } : {}),
  };
}

/**
 * Segment a session into topical chapters so A -> B -> C -> A interleaved threads
 * become distinct chapters that can be searched, folded, and stitched later.
 */
const TOPIC_SHIFT_CUE_RE =
  /\b(?:back to|switch(?:ing)? (?:gears|topic|task)|different topic|new task|side question|unrelated|also explain|meanwhile|moving on|on another note)\b|換個話題|講返|返去|順便|另外問/i;

export function segmentSessionIntoChapters(
  session: SessionInput,
  turnEmbeddings?: Map<number, number[]>,
): ChapterInput[] {
  const turns = session.turns;
  if (turns.length === 0) return [];
  if (turns.length <= 2) {
    return [buildChapterFromTurns(turns, 0, session.title)];
  }

  const chapters: ChapterInput[] = [];
  const earlierChapterTokens: Array<Set<string>> = [];
  let currentTurns: TurnInput[] = [];
  let currentTokens = new Set<string>();
  let currentAnchors = new Set<string>();
  let pendingTransition: {
    transitionKind: ChapterTransitionKind;
    revisitsChapterIndex?: number;
    transitionCue?: string;
  } = { transitionKind: 'start' };

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    if (!turn) continue;

    if (currentTurns.length === 0) {
      currentTurns.push(turn);
      for (const tok of tokenizeToArray(turn.content)) currentTokens.add(tok);
      for (const ref of turn.fileRefs ?? []) currentAnchors.add(ref.toLowerCase());
      continue;
    }

    const prevTurn = currentTurns[currentTurns.length - 1];
    let shouldSplit = false;
    let nextTransition: typeof pendingTransition = { transitionKind: 'jump' };

    if (turn.role === 'user' && currentTurns.length >= 2) {
      const prevMs = Date.parse(prevTurn?.timestamp ?? '');
      const curMs = Date.parse(turn.timestamp ?? '');
      const timeGap = Number.isFinite(prevMs) && Number.isFinite(curMs) ? curMs - prevMs : 0;

      const turnTokens = new Set(tokenizeToArray(turn.content));
      const lexicalOverlap = jaccardSimilarity(currentTokens, turnTokens);

      const turnAnchors = new Set((turn.fileRefs ?? []).map((r) => r.toLowerCase()));
      const anchorShift =
        currentAnchors.size > 0 && turnAnchors.size > 0 && jaccardSimilarity(currentAnchors, turnAnchors) === 0;

      let bestEarlierIdx = -1;
      let bestEarlierSim = 0;
      for (let idx = 0; idx < earlierChapterTokens.length; idx += 1) {
        const prevSet = earlierChapterTokens[idx];
        if (!prevSet) continue;
        const sim = jaccardSimilarity(prevSet, turnTokens);
        if (sim > bestEarlierSim) {
          bestEarlierSim = sim;
          bestEarlierIdx = idx;
        }
      }
      const revisitsEarlierChapter = bestEarlierIdx >= 0 && bestEarlierSim >= 0.08;
      const hasShiftCue = TOPIC_SHIFT_CUE_RE.test(turn.content);

      const prevVec = prevTurn ? turnEmbeddings?.get(prevTurn.turnIndex) : undefined;
      const curVec = turnEmbeddings?.get(turn.turnIndex);
      const embedDrop = prevVec && curVec ? cosineSimilarity(prevVec, curVec) < 0.45 : false;

      // Split on strong topical boundary signals without over-splitting normal follow-ups.
      if (timeGap >= DEFAULT_CHAPTER_TIME_GAP_MS) {
        shouldSplit = true;
      } else if (anchorShift && lexicalOverlap < 0.25) {
        shouldSplit = true;
      } else if (revisitsEarlierChapter && lexicalOverlap < 0.08) {
        shouldSplit = true;
      } else if (hasShiftCue && lexicalOverlap < 0.18 && turnTokens.size >= 3) {
        shouldSplit = true;
      } else if (lexicalOverlap < 0.08 && turnTokens.size >= 4 && currentTurns.length >= 4) {
        shouldSplit = true;
      } else if (embedDrop && lexicalOverlap < 0.2) {
        shouldSplit = true;
      }

      if (shouldSplit) {
        const cue = redactText(turn.content).text.replace(/\s+/g, ' ').trim().slice(0, 140);
        if (revisitsEarlierChapter) {
          nextTransition = {
            transitionKind: 'return',
            revisitsChapterIndex: bestEarlierIdx,
            transitionCue: cue,
          };
        } else if (lexicalOverlap > 0) {
          nextTransition = { transitionKind: 'evolved', transitionCue: cue };
        } else {
          nextTransition = { transitionKind: 'jump', transitionCue: cue };
        }
      }
    }

    if (shouldSplit) {
      chapters.push(buildChapterFromTurns(currentTurns, chapters.length, session.title, pendingTransition));
      earlierChapterTokens.push(currentTokens);
      pendingTransition = nextTransition;
      currentTurns = [turn];
      currentTokens = new Set(tokenizeToArray(turn.content));
      currentAnchors = new Set((turn.fileRefs ?? []).map((r) => r.toLowerCase()));
    } else {
      currentTurns.push(turn);
      for (const tok of tokenizeToArray(turn.content)) currentTokens.add(tok);
      for (const ref of turn.fileRefs ?? []) currentAnchors.add(ref.toLowerCase());
    }
  }

  if (currentTurns.length > 0) {
    chapters.push(buildChapterFromTurns(currentTurns, chapters.length, session.title, pendingTransition));
  }

  return chapters;
}

export interface StitchSessionContext {
  totalChaptersInSession: number;
  allChaptersMeta: Array<{ chapterIndex: number; title: string; startTurn: number; endTurn: number }>;
  turnsByChapterId: Map<
    number,
    Array<{ turnIndex: number; role: TurnInput['role']; content: string; timestamp: string; hasSecrets: boolean }>
  >;
}

export function buildStitchedTimeline(params: {
  query: string;
  accountScope?: string;
  hits: ChapterHit[];
  sessionContexts: Map<number, StitchSessionContext>;
  revealSecrets?: boolean;
}): StitchedTimeline {
  const bySession = new Map<number, ChapterHit[]>();
  for (const hit of params.hits) {
    const arr = bySession.get(hit.sessionId) ?? [];
    arr.push(hit);
    bySession.set(hit.sessionId, arr);
  }

  const groups: StitchedGroup[] = [];
  let totalSegments = 0;
  let totalOmittedChapters = 0;
  let totalOmittedTurns = 0;

  for (const [sessionId, sessionHits] of bySession.entries()) {
    const ctx = params.sessionContexts.get(sessionId);
    if (!ctx) continue;

    // Order hits chronologically inside the thread to reconstruct the A -> ... -> A arc cleanly.
    const sortedHits = [...sessionHits].sort((a, b) => a.chapterIndex - b.chapterIndex);
    const segments: StitchedSegment[] = [];

    for (let i = 0; i < sortedHits.length; i += 1) {
      const hit = sortedHits[i];
      if (!hit) continue;
      const rawTurns = ctx.turnsByChapterId.get(hit.chapterId) ?? [];
      const turns = rawTurns.map((t) => ({
        ...t,
        content: params.revealSecrets ? t.content : redactText(t.content).text,
      }));

      let omittedBefore: OmittedInterval | undefined;
      if (i > 0) {
        const prev = sortedHits[i - 1];
        if (prev && hit.chapterIndex - prev.chapterIndex > 1) {
          const fromIdx = prev.chapterIndex + 1;
          const toIdx = hit.chapterIndex - 1;
          const skippedMeta = ctx.allChaptersMeta.filter(
            (m) => m.chapterIndex >= fromIdx && m.chapterIndex <= toIdx,
          );
          const omittedTurnCount = skippedMeta.reduce(
            (acc, m) => acc + Math.max(1, m.endTurn - m.startTurn + 1),
            0,
          );
          totalOmittedChapters += toIdx - fromIdx + 1;
          totalOmittedTurns += omittedTurnCount;
          omittedBefore = {
            omittedChapterRange: [fromIdx, toIdx],
            omittedTurnCount,
            skippedTitles: skippedMeta.map((m) =>
              params.revealSecrets ? m.title : redactText(m.title).text,
            ),
          };
        }
      }

      segments.push({
        chapterId: hit.chapterId,
        chapterIndex: hit.chapterIndex,
        chapterTitle: params.revealSecrets ? hit.chapterTitle : redactText(hit.chapterTitle).text,
        startTurn: hit.startTurn,
        endTurn: hit.endTurn,
        startedAt: hit.startedAt,
        updatedAt: hit.updatedAt,
        score: hit.score,
        turns,
        ...(omittedBefore ? { omittedBefore } : {}),
      });
      totalSegments += 1;
    }

    const firstHit = sortedHits[0];
    if (!firstHit) continue;

    groups.push({
      sessionId,
      sessionTitle: params.revealSecrets ? firstHit.sessionTitle : redactText(firstHit.sessionTitle).text,
      sourceType: firstHit.sourceType,
      accountTag: firstHit.accountTag,
      workspaceCwd: firstHit.workspaceCwd,
      sourcePath: firstHit.sourcePath,
      startedAt: firstHit.startedAt,
      updatedAt: sortedHits[sortedHits.length - 1]?.updatedAt ?? firstHit.updatedAt,
      totalChaptersInSession: ctx.totalChaptersInSession,
      matchedChapterCount: segments.length,
      segments,
    });
  }

  groups.sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  return {
    query: params.query,
    ...(params.accountScope ? { accountScope: params.accountScope } : {}),
    totalGroups: groups.length,
    totalSegments,
    totalOmittedChapters,
    totalOmittedTurns,
    groups,
  };
}

export function formatHandoffMarkdown(timeline: StitchedTimeline): string {
  const lines: string[] = [
    `# Stitched Context Handoff`,
    '',
    `- Query: \`${timeline.query}\``,
    ...(timeline.accountScope ? [`- Account Scope: \`${timeline.accountScope}\``] : []),
    `- Matched Threads: ${timeline.totalGroups} (${timeline.totalSegments} stitched chapter(s), ${timeline.totalOmittedChapters} off-topic chapter(s) omitted)`,
    '',
  ];

  for (const group of timeline.groups) {
    lines.push(
      `## [${group.accountTag}] ${group.sourceType} — ${group.sessionTitle}`,
    );
    lines.push(
      `Coordinates: account=\`${group.accountTag}\` | source=\`${group.sourceType}\` | workspace=\`${group.workspaceCwd || 'n/a'}\` | path=\`${group.sourcePath}\``,
    );
    lines.push('');

    for (const seg of group.segments) {
      if (seg.omittedBefore) {
        lines.push(
          `> ... Omitted ${seg.omittedBefore.omittedTurnCount} unrelated turn(s) in chapters ${seg.omittedBefore.omittedChapterRange[0]}..${seg.omittedBefore.omittedChapterRange[1]} (${seg.omittedBefore.skippedTitles.join(' / ')}) ...`,
        );
        lines.push('');
      }
      lines.push(
        `### Chapter ${seg.chapterIndex + 1} (turns ${seg.startTurn}-${seg.endTurn}, ${seg.startedAt}): ${seg.chapterTitle}`,
      );
      lines.push('');
      for (const turn of seg.turns) {
        lines.push(`**${turn.role}** *(turn ${turn.turnIndex})*:`);
        lines.push(turn.content);
        lines.push('');
      }
    }
  }

  return lines.join('\n').trimEnd() + '\n';
}
