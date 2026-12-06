export type MemoryKind = 'fact' | 'episodic' | 'reflection' | 'preference' | 'anchor';
export type TrustTier = 'self' | 'user' | 'external';
export type ReviewStatus = 'active' | 'superseded' | 'pending_review' | 'rejected';
export type LinkRelation =
  | 'co_occurred'
  | 'caused_by'
  | 'contradicts'
  | 'echoes_music'
  | 'same_city'
  | 'reflected_from';

export type CommitmentStatus =
  | 'open'
  | 'reminded_once'
  | 'fulfilled'
  | 'gracefully_expired'
  | 'snoozed';

export type AuditIssueType =
  | 'secret_blocked'
  | 'duplicate'
  | 'conflict'
  | 'persona_suggestion'
  | 'external_bridge_check';

export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  sourceWorld: string;
  trustTier: TrustTier;
  observerPeerId: string;
  subjectPeerId: string;
  validFrom: string;
  validUntil: string | null;
  supersededBy: string | null;
  recordedAtUtc: string;
  recordedAtLocal: string;
  recordedAtMs: number;
  summary: string;
  rawQuote: string;
  tags: string[];
  emotionalValence: number;
  importance: number;
  accessCount: number;
  lastAccessedAtMs: number;
  stabilityDays: number;
  isPinned: boolean;
  reviewStatus: ReviewStatus;
  coldArchived: boolean;
  sourceKey: string;
}

export interface MemoryLink {
  id: number;
  srcId: string;
  dstId: string;
  relation: LinkRelation;
  weight: number;
  createdAtMs: number;
  srcSummary?: string;
  peerSummary?: string;
  peerSourceWorld?: string;
}

export interface CommitmentItem {
  id: string;
  title: string;
  promiseMaker: 'user' | 'pet' | 'mutual';
  dueAtUtc: string;
  dueAtLocal: string;
  dueMs: number;
  softWindowHours: number;
  toneHint: 'gentle_nudge' | 'celebrate' | 'care_check';
  status: CommitmentStatus;
  sourceMemoryId: string;
  lastRemindedAtMs: number;
  createdAtLocal: string;
}

export interface AuditReviewItem {
  id: string;
  targetItemId: string;
  issueType: AuditIssueType;
  payload: Record<string, unknown>;
  decision: 'pending' | 'approved' | 'rejected';
  createdAtLocal: string;
  decidedAtLocal: string;
}

export interface RankedRecallItem {
  item: MemoryItem;
  score: number;
  retention: number;
  semanticScore: number;
  tier: 'exact' | 'maybe';
  matchedLinks: string[];
}

export function localIso(ms: number = Date.now()): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  const hh = pad(Math.floor(abs / 60));
  const mm = pad(abs % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`;
}

export function localDateKey(ms: number = Date.now()): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
