// Minimal DSH host service contracts consumed by dsh-remote-claude.
// Mirrors only the small stable surface needed for LlmAdapter, MCP bridge, and dsh-remote v1.
import type { IncomingMessage, ServerResponse } from "node:http";
import { brandString } from "@deepseek-ai/dsh-brand";
import type {
  AdapterRegistrationHandle,
  DirectoryRegistrationHandle,
  GenerateOptions,
  LlmAdapter,
  ToolCallId,
  ToolSchema,
} from "@deepseek-ai/dsh-llm";

export type SessionId = NonNullable<GenerateOptions["sessionId"]>;

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | Array<JsonValue>
  | { [key: string]: JsonValue };

export const asSessionId = (id: string): SessionId => brandString<SessionId>(id);
export const asToolCallId = (id: string): ToolCallId => brandString<ToolCallId>(id);

export interface DshSessionHeader {
  readonly id: SessionId;
  readonly cwd?: string;
  readonly origin?: string;
}

export interface DshSession {
  readonly id: SessionId;
  readonly header: DshSessionHeader;
}

export interface DshAgent {
  readonly id: SessionId;
  readonly session?: DshSession;
  /** `running` for the whole turn, including while a tool waits for the user's approval. */
  readonly status?: "idle" | "running";
}

export interface DshToolsRegistry {
  getAll(agent: DshAgent): ReadonlyArray<ToolSchema>;
  get?(name: string, agent: DshAgent): unknown;
}

export interface DshRemoteProject {
  dir: string;
  host: string;
  port: number;
  username: string;
  remotePath: string;
  alias?: string;
  name?: string;
  machineId?: string | null;
}

export interface DshRemoteService {
  readonly apiVersion?: number;
  listRemoteProjects(): Promise<ReadonlyArray<DshRemoteProject>> | ReadonlyArray<DshRemoteProject>;
  listMachines?(): Promise<{
    machines: ReadonlyArray<{
      id: string;
      name?: string;
      host: string;
      port?: number;
      username?: string;
      alias?: string;
    }>;
  }>;
  subscribe?(listener: (event: { type: string }) => void): () => void;
}

export interface DshWebServer {
  register(route: {
    kind: "prefix" | "exact";
    path: string;
    auth?: "anonymous" | "required" | "deny";
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  }): () => void;
}

export interface DshPermissionPresetSpec {
  readonly sandbox?: string;
  readonly approval?: string;
}

export interface DshPermissionPresetsService {
  current(session: DshSession): string;
  resolve?(name: string): DshPermissionPresetSpec | undefined;
}

export interface OptionalServices {
  sessions: { get(id: SessionId): DshSession | undefined };
  agents: { get(id: SessionId): DshAgent | undefined };
  tools: DshToolsRegistry;
  dshRemote: DshRemoteService;
  permissionPresets: DshPermissionPresetsService;
  /** Owner of the effective per-session sandbox mode, also when no named preset matches. */
  sandboxPolicy: { resolve(request: { session?: DshSession }): { readonly mode?: string } };
  webServer: DshWebServer;
}

/**
 * Safely retrieve an optional Cordis service without triggering Cordis v4's
 * `cannot get property "<name>" without inject` error on uninjected proxy properties.
 */
export function getOptionalService<K extends keyof OptionalServices>(
  ctx: PluginContext | undefined,
  key: K,
): OptionalServices[K] | undefined {
  if (!ctx) {
    return undefined;
  }
  if (typeof ctx.get === "function") {
    return ctx.get(key);
  }
  return (ctx as unknown as Partial<OptionalServices>)[key];
}

export interface PluginContext {
  llm: {
    registerConfigurableProviders(
      providers: Array<{
        provider: string;
        displayName: string;
        settingsNs: string;
        settingsPath: Array<string>;
      }>,
    ): DirectoryRegistrationHandle;
    registerAdapter(providers: Array<string>, adapter: LlmAdapter): AdapterRegistrationHandle;
  };
  logger?: {
    info?(msg: string): void;
    warn?(msg: string): void;
    error?(msg: string): void;
    debug?(msg: string): void;
  };
  sessions?: {
    get(id: SessionId): DshSession | undefined;
  };
  agents?: {
    get(id: SessionId): DshAgent | undefined;
  };
  tools?: DshToolsRegistry;
  permissionPresets?: DshPermissionPresetsService;
  webServer?: DshWebServer;
  get?<K extends keyof OptionalServices>(name: K): OptionalServices[K] | undefined;
  inject?(deps: Array<string>, cb: (host: PluginContext) => void): void;
  effect?(fn: () => (() => void) | void, label?: string): void;
  emit?(event: string, ...args: Array<unknown>): void;
}
