import {
  showUsageDashboard,
  type UsageDashboardSource,
} from "../../usage/usage-dashboard-text.js";
import type {
  TelegramControlFeatureGateway,
  TelegramControlOutcome,
  TelegramControlRequest,
} from "../telegram-application.contracts.js";
import { TelegramControlError } from "../telegram-application.contracts.js";
import type { TelegramBotApiCall } from "./telegram-bot-api.gateway.js";
import {
  handleLabsCallback,
  showLabs,
  type LabsCallbackAction,
  type LabsRepository,
} from "./telegram-labs.js";
import {
  handleSettingsCallback,
  handleSettingsInput,
  showSettings,
  type SettingsCallbackAction,
  type TelegramSettingsRepository,
} from "./telegram-settings.js";
import {
  handleStatusCallback,
  showSystemStatus,
  type ExaConnectionTester,
  type StatusCallbackAction,
  type SystemStatusRepository,
} from "./telegram-status.js";

type LegacyRepository = Record<string, unknown>;
type SettingsOperations = {
  show: (...args: Parameters<typeof showSettings>) => Promise<unknown>;
  callback: (...args: Parameters<typeof handleSettingsCallback>) => Promise<unknown>;
  input: (...args: Parameters<typeof handleSettingsInput>) => Promise<unknown>;
};
type LabsOperations = {
  show: (...args: Parameters<typeof showLabs>) => Promise<unknown>;
  callback: (...args: Parameters<typeof handleLabsCallback>) => Promise<unknown>;
};
type StatusOperations = {
  show: (...args: Parameters<typeof showSystemStatus>) => Promise<unknown>;
  callback: (...args: Parameters<typeof handleStatusCallback>) => Promise<unknown>;
};

type CallbackPayload = {
  callbackId: string;
  messageId: number;
  action: unknown;
};
type SettingsInputPayload = {
  text: string;
  replyToMessageId: number;
};

function callbackPayload(value: unknown): CallbackPayload {
  const payload = value as Partial<CallbackPayload> | undefined;
  if (
    !payload ||
    typeof payload.callbackId !== "string" ||
    !payload.callbackId.trim() ||
    !Number.isSafeInteger(payload.messageId) ||
    (payload.messageId as number) <= 0 ||
    !payload.action
  ) {
    throw new TelegramControlError("malformed_callback", "Invalid callback payload");
  }
  return payload as CallbackPayload;
}

function callback(request: TelegramControlRequest, payload: CallbackPayload) {
  return {
    id: payload.callbackId,
    from: { id: request.actorId },
    message: {
      message_id: payload.messageId,
      chat: { id: request.chatId, type: request.chatType },
    },
  };
}

function abortableTelegramCall(
  callTelegram: TelegramBotApiCall,
  signal?: AbortSignal,
): TelegramBotApiCall {
  return async (token, method, payload) => {
    signal?.throwIfAborted();
    return callTelegram(token, method, payload, { signal });
  };
}

function abortableDependency<T extends object>(dependency: T, signal?: AbortSignal): T {
  if (!signal) return dependency;
  return new Proxy(dependency, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        signal.throwIfAborted();
        const result = value.apply(target, args);
        if (!result || typeof (result as Promise<unknown>).then !== "function") {
          signal.throwIfAborted();
          return result;
        }
        return (result as Promise<unknown>).then(
          (resolved) => {
            signal.throwIfAborted();
            return resolved;
          },
          (error) => {
            signal.throwIfAborted();
            throw error;
          },
        );
      };
    },
  });
}

/** Runs the typed `/settings` screen; only the name still says legacy. */
export class TelegramLegacySettingsGateway implements TelegramControlFeatureGateway {
  constructor(
    private readonly token: string,
    private readonly channelId: string,
    private readonly repository: LegacyRepository,
    private readonly callTelegram: TelegramBotApiCall,
    private readonly operations: SettingsOperations = {
      show: showSettings,
      callback: handleSettingsCallback,
      input: handleSettingsInput,
    },
  ) {}

  async execute(request: TelegramControlRequest, signal?: AbortSignal): Promise<TelegramControlOutcome> {
    signal?.throwIfAborted();
    const callTelegram = abortableTelegramCall(this.callTelegram, signal);
    const repository = abortableDependency(
      this.repository,
      signal,
    ) as unknown as TelegramSettingsRepository;
    if (request.route.kind !== "settings") {
      throw new TelegramControlError("malformed_command", "Expected settings route");
    }
    if (request.route.action === "open") {
      const result = await this.operations.show({
        token: this.token,
        channelId: this.channelId,
        chatId: request.chatId,
        userId: request.actorId,
        repository,
        callTelegram,
      });
      signal?.throwIfAborted();
      return { status: "settings_ready", result };
    }
    if (request.route.action === "callback") {
      const payload = callbackPayload(request.route.payload);
      const result = await this.operations.callback(
        callback(request, payload),
        payload.action as SettingsCallbackAction,
        {
          token: this.token,
          channelId: this.channelId,
          userId: request.actorId,
          repository,
          callTelegram,
        },
      );
      signal?.throwIfAborted();
      return { status: "settings_updated", result };
    }
    const payload = request.route.payload as Partial<SettingsInputPayload> | undefined;
    if (
      typeof payload?.text !== "string" ||
      !Number.isSafeInteger(payload.replyToMessageId) ||
      (payload.replyToMessageId as number) <= 0
    ) {
      throw new TelegramControlError("malformed_command", "Invalid settings input");
    }
    const result = await this.operations.input(
      {
        text: payload.text,
        chat: { id: request.chatId },
        reply_to_message: { message_id: payload.replyToMessageId as number },
      },
      {
        token: this.token,
        channelId: this.channelId,
        userId: request.actorId,
        repository,
        callTelegram,
      },
    );
    signal?.throwIfAborted();
    return { status: "settings_updated", result };
  }
}

/** Runs the typed, version-fenced `/labs` screen; only the name still says legacy. */
export class TelegramLegacyLabsGateway implements TelegramControlFeatureGateway {
  constructor(
    private readonly token: string,
    private readonly channelId: string,
    private readonly repository: LegacyRepository,
    private readonly callTelegram: TelegramBotApiCall,
    private readonly operations: LabsOperations = {
      show: showLabs,
      callback: handleLabsCallback,
    },
  ) {}

  async execute(request: TelegramControlRequest, signal?: AbortSignal): Promise<TelegramControlOutcome> {
    signal?.throwIfAborted();
    const callTelegram = abortableTelegramCall(this.callTelegram, signal);
    const repository = abortableDependency(
      this.repository,
      signal,
    ) as unknown as LabsRepository;
    if (request.route.kind !== "labs") {
      throw new TelegramControlError("malformed_command", "Expected Labs route");
    }
    if (request.route.action === "open") {
      const result = await this.operations.show({
        token: this.token,
        channelId: this.channelId,
        chatId: request.chatId,
        userId: request.actorId,
        repository,
        callTelegram,
      });
      signal?.throwIfAborted();
      return { status: "labs_ready", result };
    }
    const payload = callbackPayload(request.route.payload);
    const result = await this.operations.callback(
      callback(request, payload),
      payload.action as LabsCallbackAction,
      {
        token: this.token,
        channelId: this.channelId,
        userId: request.actorId,
        repository,
        callTelegram,
      },
    );
    signal?.throwIfAborted();
    return { status: "labs_updated", result };
  }
}

/** Runs the typed `/stats` screen; only the name still says legacy. */
export class TelegramLegacyStatsGateway implements TelegramControlFeatureGateway {
  constructor(
    private readonly token: string,
    private readonly channelId: string,
    private readonly repository: LegacyRepository,
    private readonly callTelegram: TelegramBotApiCall,
    private readonly show: typeof showUsageDashboard = showUsageDashboard,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(request: TelegramControlRequest, signal?: AbortSignal): Promise<TelegramControlOutcome> {
    signal?.throwIfAborted();
    if (request.route.kind !== "stats") {
      throw new TelegramControlError("malformed_command", "Expected stats route");
    }
    const dashboard = await this.show({
      token: this.token,
      channelId: this.channelId,
      chatId: request.chatId,
      repository: abortableDependency(
        this.repository,
        signal,
      ) as unknown as UsageDashboardSource,
      callTelegram: abortableTelegramCall(this.callTelegram, signal),
      now: this.now,
    });
    signal?.throwIfAborted();
    return { status: "stats_ready", dashboard };
  }
}

/** Runs the typed `/status` screen and its one-search Exa test; only the name still says legacy. */
export class TelegramLegacyStatusGateway implements TelegramControlFeatureGateway {
  private providerNames(): string[] {
    return typeof this.providerNamesSource === "function"
      ? this.providerNamesSource()
      : this.providerNamesSource;
  }

  constructor(
    private readonly token: string,
    private readonly channelId: string,
    private readonly repository: LegacyRepository,
    private readonly callTelegram: TelegramBotApiCall,
    private readonly aiProvider: Record<string, unknown>,
    // A thunk as well as an array: the composition root builds this gateway
    // before the container exists, so the provider's `names` cannot be read
    // there. An array is still accepted, which keeps every existing caller and
    // test unchanged.
    private readonly providerNamesSource: string[] | (() => string[]),
    private readonly appVersion: string,
    private readonly operations: StatusOperations = {
      show: showSystemStatus,
      callback: handleStatusCallback,
    },
    private readonly now: () => Date = () => new Date(),
    private readonly timeZone = "Europe/Madrid",
    private readonly cooldownStore: Map<string, number> = new Map(),
  ) {}

  async execute(request: TelegramControlRequest, signal?: AbortSignal): Promise<TelegramControlOutcome> {
    signal?.throwIfAborted();
    const callTelegram = abortableTelegramCall(this.callTelegram, signal);
    const repository = abortableDependency(
      this.repository,
      signal,
    ) as unknown as SystemStatusRepository;
    if (request.route.kind !== "status") {
      throw new TelegramControlError("malformed_command", "Expected status route");
    }
    if (request.route.action === "open") {
      const dashboard = await this.operations.show({
        token: this.token,
        channelId: this.channelId,
        chatId: request.chatId,
        repository,
        callTelegram,
        providerNames: this.providerNames(),
        appVersion: this.appVersion,
        now: this.now,
        timeZone: this.timeZone,
      });
      signal?.throwIfAborted();
      return { status: "status_ready", dashboard };
    }
    const payload = callbackPayload(request.route.payload);
    const result = await this.operations.callback(
      callback(request, payload),
      payload.action as StatusCallbackAction,
      {
        token: this.token,
        channelId: this.channelId,
        repository,
        callTelegram,
        aiProvider: abortableDependency(this.aiProvider, signal) as unknown as ExaConnectionTester,
        providerNames: this.providerNames(),
        appVersion: this.appVersion,
        now: this.now,
        timeZone: this.timeZone,
        cooldownStore: abortableDependency(this.cooldownStore, signal),
      },
    );
    signal?.throwIfAborted();
    return { status: "status_updated", result };
  }
}
