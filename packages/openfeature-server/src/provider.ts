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
} from "@openfeature/server-sdk";
import {
  PallattuFlagsClient,
  type ContextValue,
  type EvaluationContext,
  type EvaluationDetails,
  type PallattuFlagsClientOptions,
} from "@pallattu/flags";

function toPallattuContext(context?: OfEvaluationContext): EvaluationContext | undefined {
  if (!context) {
    return undefined;
  }
  return context as unknown as Record<string, ContextValue> & EvaluationContext;
}

function mapErrorCode(code: EvaluationDetails<unknown>["errorCode"]): ErrorCode | undefined {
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

function toResolutionDetails<T>(details: EvaluationDetails<T>): ResolutionDetails<T> {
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
 * OpenFeature Server Provider wrapping @pallattu/flags.
 */
export class PallattuServerProvider implements Provider {
  readonly metadata: ProviderMetadata = {
    name: "pallattu-flags-server-provider",
  };
  readonly runsOn = "server" as const;
  readonly events = new OpenFeatureEventEmitter();

  private readonly client: PallattuFlagsClient;
  private readonly ownsClient: boolean;
  private unsubscribers: Array<() => void> = [];

  constructor(clientOrOptions: PallattuFlagsClient | PallattuFlagsClientOptions) {
    if (clientOrOptions instanceof PallattuFlagsClient) {
      this.client = clientOrOptions;
      this.ownsClient = false;
    } else {
      this.client = new PallattuFlagsClient(clientOrOptions);
      this.ownsClient = true;
    }

    this.unsubscribers.push(
      this.client.on("change", ({ current }) => {
        this.events.emit(ProviderEvents.ConfigurationChanged, {
          flagsChanged: Object.keys(current.flags),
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

  getClient(): PallattuFlagsClient {
    return this.client;
  }

  async initialize(): Promise<void> {
    this.client.start();
    await this.client.ready();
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

  async resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: OfEvaluationContext,
    _logger: Logger
  ): Promise<ResolutionDetails<boolean>> {
    return toResolutionDetails(
      this.client.evaluateBoolean(flagKey, defaultValue, toPallattuContext(context))
    );
  }

  async resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    context: OfEvaluationContext,
    _logger: Logger
  ): Promise<ResolutionDetails<string>> {
    return toResolutionDetails(
      this.client.evaluateString(flagKey, defaultValue, toPallattuContext(context))
    );
  }

  async resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    context: OfEvaluationContext,
    _logger: Logger
  ): Promise<ResolutionDetails<number>> {
    return toResolutionDetails(
      this.client.evaluateNumber(flagKey, defaultValue, toPallattuContext(context))
    );
  }

  async resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    context: OfEvaluationContext,
    _logger: Logger
  ): Promise<ResolutionDetails<T>> {
    const res = this.client.evaluateObject(
      flagKey,
      defaultValue as Record<string, unknown>,
      toPallattuContext(context)
    );
    return toResolutionDetails(res) as ResolutionDetails<T>;
  }
}
