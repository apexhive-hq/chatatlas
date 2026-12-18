import type { VALID_SOURCES } from './constants.js';

export type SourceType = (typeof VALID_SOURCES)[number];

export type TurnRole = 'user' | 'assistant' | 'system' | 'tool';

export interface TurnInput {
  turnIndex: number;
  role: TurnRole;
  content: string;
  timestamp?: string;
  toolNames?: string[];
  fileRefs?: string[];
}

export interface SessionInput {
  sourceType: SourceType;
  accountTag: string;
  externalId: string;
  title: string;
  workspaceCwd?: string;
  sourcePath: string;
  startedAt: string;
  updatedAt: string;
  turns: TurnInput[];
  fingerprint: string;
}

export type ChapterTransitionKind = 'start' | 'evolved' | 'jump' | 'return';

export interface ChapterInput {
  chapterIndex: number;
  startTurn: number;
  endTurn: number;
  title: string;
  summary: string;
  keywords: string[];
  fileRefs: string[];
  startedAt: string;
  updatedAt: string;
  searchBody: string;
  transitionKind: ChapterTransitionKind;
  revisitsChapterIndex?: number;
  transitionCue?: string;
  embedding?: number[];
}

export interface ChapterRecord extends ChapterInput {
  id: number;
  sessionId: number;
}

export interface RedactionFinding {
  kind: string;
  preview: string;
}

export interface SearchOptions {
  query: string;
  account?: string;
  source?: SourceType;
  since?: string;
  until?: string;
  cwd?: string;
  sessionId?: number;
  limit?: number;
  revealSecrets?: boolean;
  queryEmbedding?: number[];
}

export interface ChapterHit {
  chapterId: number;
  sessionId: number;
  chapterIndex: number;
  sourceType: SourceType;
  accountTag: string;
  workspaceCwd: string;
  sessionTitle: string;
  chapterTitle: string;
  summary: string;
  snippet: string;
  startTurn: number;
  endTurn: number;
  startedAt: string;
  updatedAt: string;
  sourcePath: string;
  score: number;
  matchedClues: number;
  totalClues: number;
  hasSecrets: boolean;
  fileRefs: string[];
}

export interface OmittedInterval {
  omittedChapterRange: [number, number];
  omittedTurnCount: number;
  skippedTitles: string[];
}

export interface StitchedSegment {
  chapterId: number;
  chapterIndex: number;
  chapterTitle: string;
  startTurn: number;
  endTurn: number;
  startedAt: string;
  updatedAt: string;
  score: number;
  turns: Array<{
    turnIndex: number;
    role: TurnRole;
    content: string;
    timestamp: string;
    hasSecrets: boolean;
  }>;
  omittedBefore?: OmittedInterval;
}

export interface StitchedGroup {
  sessionId: number;
  sessionTitle: string;
  sourceType: SourceType;
  accountTag: string;
  workspaceCwd: string;
  sourcePath: string;
  startedAt: string;
  updatedAt: string;
  totalChaptersInSession: number;
  matchedChapterCount: number;
  segments: StitchedSegment[];
}

export interface StitchedTimeline {
  query: string;
  accountScope?: string;
  totalGroups: number;
  totalSegments: number;
  totalOmittedChapters: number;
  totalOmittedTurns: number;
  groups: StitchedGroup[];
}

export interface SourceRecord {
  id: number;
  sourceType: SourceType;
  accountTag: string;
  rootPath: string;
  autoDiscovered: boolean;
  lastSyncAt: string | null;
}

export interface SyncSummary {
  filesScanned: number;
  filesSkipped: number;
  sessionsInserted: number;
  sessionsUpdated: number;
  sessionsUnchanged: number;
  chaptersIndexed: number;
  turnsIndexed: number;
  warnings: string[];
}

export interface LocalModelConfig {
  provider: 'ollama' | 'openai-compat';
  endpoint: string;
  chatModel?: string;
  embedModel?: string;
  allowRemote?: boolean;
}
