import type {
  FactoryViewerAuthorizer,
  FactoryViewerCaller,
  FactoryViewerGatewayOptions,
  FactoryViewerRequest,
  FactoryWriteSettings,
} from "./contracts.ts";

type Params = Record<string, unknown>;

export interface ReadContext {
  options: FactoryViewerGatewayOptions;
  schemaVersion: number;
  authorizer: FactoryViewerAuthorizer;
  configuredIds(): string[];
  writableWorkspace(workspaceId: string): boolean;
  requestCaller(request: FactoryViewerRequest): FactoryViewerCaller;
  requireWorkspace(params: Params, caller: FactoryViewerCaller): Promise<string>;
  register(
    method: string,
    handler: (params: Params, caller: FactoryViewerCaller, request: FactoryViewerRequest) => Promise<unknown>,
  ): void;
}

export interface WriteContext extends ReadContext {
  settings: FactoryWriteSettings;
  writer: NonNullable<FactoryViewerGatewayOptions["writer"]>;
  requireWritableWorkspace(params: Params, caller: FactoryViewerCaller): Promise<string>;
  registerWrite(method: string, handler: (params: Params, caller: FactoryViewerCaller) => Promise<unknown>): void;
}
