import {
  ErrorCode,
  OpenFeatureEventEmitter,
  ProviderEvents,
  type EvaluationContext as OfEvaluationContext,
  type JsonValue,
  type Logger,
  type Provider,
  type ProviderMetadata,
  type ResolutionDetails,
} from "@openfeature/web-sdk";
import {
  PallattuWebClient,
  type PallattuWebClientOptions,
  type WebContextValue,
  type WebEvaluationContext,
  type WebEvaluationDetails,
} from "@pallattu/flags-web";

function toWebContext(context?: OfEvaluationContext): WebEvaluationContext {
  if (!context) {
    return {};
  }
  return context as unknown as Record<string, WebContextValue> & WebEvaluationContext;
}

function mapErrorCode(code: WebEvaluationDetails<unknown>["errorCode"]): ErrorCode | undefined {
  switch (code) {
    case "PROVIDER_NOT_READY":
      return ErrorCode.PROVIDER_NOT_READY;
    case "FLAG_NOT_FOUND":
      return ErrorCode.FLAG_NOT_FOUND;
    case "PARSE_ERROR":
      return ErrorCode.PARSE_ERROR;
    case "TYPE_MISMATCH":
      return ErrorCode.TYPE_MISMATCH;
    case "GENERAL":
      return ErrorCode.GENERAL;
    default:
      return undefined;
  }
}

function toResolutionDetails<T>(details: WebEvaluationDetails<T>): ResolutionDetails<T> {
  return {
    value: details.value,
    variant: details.variant,
    reason: details.reason,
    errorCode: mapErrorCode(details.errorCode),
    errorMessage: details.errorMessage,
    flagMetadata: details.flagMetadata,
  };
}

/**
 * OpenFeature Web Provider wrapping @pallattu/flags-web.
 */
export class PallattuWebProvider implements Provider {
  readonly metadata: ProviderMetadata = {
    name: "pallattu-flags-web-provider",
  };
  readonly runsOn = "client" as const;
  readonly events = new OpenFeatureEventEmitter();

  private readonly client: PallattuWebClient;
  private readonly ownsClient: boolean;
  private unsubscribers: Array<() => void> = [];

  constructor(clientOrOptions: PallattuWebClient | PallattuWebClientOptions) {
    if (clientOrOptions instanceof PallattuWebClient) {
      this.client = clientOrOptions;
      this.ownsClient = false;
    } else {
      this.client = new PallattuWebClient(clientOrOptions);
      this.ownsClient = true;
    }

    this.unsubscribers.push(
      this.client.on("change", ({ current }) => {
        this.events.emit(ProviderEvents.ConfigurationChanged, {
          flagsChanged: Object.keys(current),
        });
      }),
      this.client.on("error", (err) => {
        this.events.emit(ProviderEvents.Error, {
          message: err.message,
          errorCode: ErrorCode.GENERAL,
        });
      })
    );
  }

  getClient(): PallattuWebClient {
    return this.client;
  }

  async initialize(context?: OfEvaluationContext): Promise<void> {
    if (context && Object.keys(context).length > 0) {
      await this.client.setContext(toWebContext(context));
    } else {
      this.client.start();
    }
    await this.client.ready();
  }

  async onContextChange(
    _oldContext: OfEvaluationContext,
    newContext: OfEvaluationContext
  ): Promise<void> {
    await this.client.setContext(toWebContext(newContext));
  }

  async onClose(): Promise<void> {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];
    if (this.ownsClient) {
      this.client.close();
    }
  }

  resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    _context: OfEvaluationContext,
    _logger: Logger
  ): ResolutionDetails<boolean> {
    return toResolutionDetails(this.client.evaluateBoolean(flagKey, defaultValue));
  }

  resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    _context: OfEvaluationContext,
    _logger: Logger
  ): ResolutionDetails<string> {
    return toResolutionDetails(this.client.evaluateString(flagKey, defaultValue));
  }

  resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    _context: OfEvaluationContext,
    _logger: Logger
  ): ResolutionDetails<number> {
    return toResolutionDetails(this.client.evaluateNumber(flagKey, defaultValue));
  }

  resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    _context: OfEvaluationContext,
    _logger: Logger
  ): ResolutionDetails<T> {
    const res = this.client.evaluateObject(
      flagKey,
      defaultValue as Record<string, unknown>
    );
    return toResolutionDetails(res) as ResolutionDetails<T>;
  }
}
