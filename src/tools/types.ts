import type { ConfluenceMode } from "../shared/confluence";
import type { HistoryPort } from "../shared/history";
import type { AskUserRequest } from "../shared/question";
import type { RoutineDraft } from "../shared/routine-schedule";
import type { SkillDraft } from "../shared/skill-draft";
import type {
  ApprovalKind,
  ApprovalOutcome,
  BrowserHandoffOutcome,
  QuestionOutcome,
  Routine,
  SkillFile,
  SkillSaveOutcome,
} from "../shared/types";

export type CapturedBrowserResponse = {
  url: string;
  method: string;
  status: number;
  contentType: string;
  body: string;
};

export type BrowserCaptureResult = {
  /** The URL the page ended on, which may be an SSO or error page. */
  pageUrl: string;
  responses: CapturedBrowserResponse[];
};

export type BrowserCaptureOptions = {
  /** Origins the capture may navigate to and record. The tool supplies this. */
  allowedOrigins?: string[];
  urlPattern?: string;
  settleMs?: number;
  maxBodies?: number;
  maxBodyChars?: number;
};

export interface BrowserControl {
  navigate(agentId: string, url: string): Promise<string>;
  snapshot(agentId: string): Promise<string>;
  click(agentId: string, selector: string): Promise<string>;
  type(agentId: string, selector: string, text: string, submit: boolean): Promise<string>;
  capture(
    agentId: string,
    url: string,
    options?: BrowserCaptureOptions,
  ): Promise<BrowserCaptureResult>;
}

export const MAX_CHECKPOINT_BYTES = 2_000_000;

export type RoutinePort = {
  list(agentId: string): Routine[];
  create(agentId: string, draft: RoutineDraft): Routine;
  remove(agentId: string, id: string): Routine;
};

export type CheckpointPort = {
  capture(file: string, previous: Buffer | null, existed?: boolean): void;
};

export type ApprovalToolRequest = {
  kind: ApprovalKind;
  title: string;
  command: string;
  cwd: string;
  reason: string;
};

export type SkillActivation = {
  id: string;
  name: string;
  description: string;
  version: string | null;
  body: string;
  dir: string;
  files: SkillFile[];
};

export type SystemPort = {
  status(): Promise<string>;
  locate(input: { symbol: string; repo?: string; kind?: string; id?: string; limit?: number }): Promise<string>;
  related(input: { id: string; direction?: "in" | "out" | "both"; kind?: string; depth?: number; limit?: number }): Promise<string>;
  path(input: { from: string; to: string; maxHops?: number }): Promise<string>;
  impact(input: { base?: string; head?: string; paths?: string[]; limit?: number }): Promise<string>;
};

export type ToolContext = {
  agentId: string;
  workspaceDir: string | null;
  skillDir?: string;
  skills?: SkillActivation[];
  onSkillUsed?: (id: string) => void;
  writeRoot?: string;
  model?: string;
  turnId?: string;
  browser: BrowserControl;
  githubPat: string | null;
  jiraToken: string | null;
  jiraSite: string | null;
  confluenceToken: string | null;
  confluenceSite: string | null;
  confluenceEmail: string | null;
  confluenceMode: ConfluenceMode;
  datadogUrl?: string | null;
  explore?: (question: string) => Promise<string>;
  review?: (target: string) => Promise<string>;
  checkpoint?: CheckpointPort;
  requestApproval?: (request: ApprovalToolRequest) => Promise<ApprovalOutcome>;
  askUser?: (request: AskUserRequest) => Promise<QuestionOutcome>;
  handoff?: (reason: string) => Promise<BrowserHandoffOutcome>;
  saveSkill?: (draft: SkillDraft) => Promise<SkillSaveOutcome>;
  history?: HistoryPort;
  routines?: RoutinePort;
  system?: SystemPort;
  log?: (message: string) => void;
};

export type AppTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: (args: unknown, ctx: ToolContext) => Promise<string>;
};
