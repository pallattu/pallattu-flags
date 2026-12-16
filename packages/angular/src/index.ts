import {
  APP_INITIALIZER,
  DestroyRef,
  Directive,
  InjectionToken,
  TemplateRef,
  ViewContainerRef,
  effect,
  inject,
  input,
  makeEnvironmentProviders,
  signal,
  type EnvironmentProviders,
  type Signal,
} from "@angular/core";
import { Router, type CanActivateFn, type CanMatchFn, type UrlTree } from "@angular/router";
import {
  PallattuWebClient,
  type PallattuWebClientOptions,
} from "@pallattu/flags-web";

/** Injection token holding the active PallattuWebClient instance. */
export const PALLATTU_FLAGS_CLIENT = new InjectionToken<PallattuWebClient>(
  "PALLATTU_FLAGS_CLIENT"
);

/**
 * Registers PallattuWebClient in Angular DI and awaits client.ready() during app initialization.
 */
export function provideFeatureFlags(
  clientOrOptions: PallattuWebClient | PallattuWebClientOptions
): EnvironmentProviders {
  return makeEnvironmentProviders([
    {
      provide: PALLATTU_FLAGS_CLIENT,
      useFactory: () => {
        const destroyRef = inject(DestroyRef);
        const ownsClient = !(clientOrOptions instanceof PallattuWebClient);
        const client = ownsClient
          ? new PallattuWebClient(clientOrOptions)
          : clientOrOptions;
        if (ownsClient) {
          destroyRef.onDestroy(() => client.close());
        }
        return client;
      },
    },
    {
      provide: APP_INITIALIZER,
      multi: true,
      useFactory: () => {
        const client = inject(PALLATTU_FLAGS_CLIENT);
        return () => client.ready();
      },
    },
  ]);
}

/** Injects the active PallattuWebClient from Angular DI. */
export function injectFlagsClient(): PallattuWebClient {
  return inject(PALLATTU_FLAGS_CLIENT);
}

function readTypedFlag<T>(
  client: PallattuWebClient,
  flagKey: string,
  defaultValue: T,
  type?: "boolean" | "string" | "number" | "object"
): T {
  const kind =
    type ??
    (typeof defaultValue === "boolean"
      ? "boolean"
      : typeof defaultValue === "string"
        ? "string"
        : typeof defaultValue === "number"
          ? "number"
          : "object");

  switch (kind) {
    case "boolean":
      return client.getBooleanValue(flagKey, defaultValue as boolean) as T;
    case "string":
      return client.getStringValue(flagKey, defaultValue as string) as T;
    case "number":
      return client.getNumberValue(flagKey, defaultValue as number) as T;
    case "object":
      return client.getObjectValue(
        flagKey,
        defaultValue as Record<string, unknown>
      ) as T;
  }
}

/** Returns a reactive Angular Signal bound to a feature flag value. */
export function injectFlag<T>(
  flagKey: string,
  defaultValue: T,
  type?: "boolean" | "string" | "number" | "object"
): Signal<T> {
  const client = injectFlagsClient();
  const destroyRef = inject(DestroyRef);
  const state = signal<T>(readTypedFlag(client, flagKey, defaultValue, type));

  const unsubscribe = client.on("change", () => {
    state.set(readTypedFlag(client, flagKey, defaultValue, type));
  });
  destroyRef.onDestroy(unsubscribe);

  return state.asReadonly();
}

export function injectBooleanFlag(flagKey: string, defaultValue: boolean): Signal<boolean> {
  return injectFlag(flagKey, defaultValue, "boolean");
}

export function injectStringFlag(flagKey: string, defaultValue: string): Signal<string> {
  return injectFlag(flagKey, defaultValue, "string");
}

export function injectNumberFlag(flagKey: string, defaultValue: number): Signal<number> {
  return injectFlag(flagKey, defaultValue, "number");
}

export function injectObjectFlag<T extends Record<string, unknown> | unknown[]>(
  flagKey: string,
  defaultValue: T
): Signal<T> {
  return injectFlag(flagKey, defaultValue, "object");
}

export interface FeatureFlagGuardOptions {
  defaultValue?: boolean;
  redirectTo?: string;
}

/** Functional Angular route guard gating navigation on a boolean feature flag. */
export function createFeatureFlagGuard(
  flagKey: string,
  options: FeatureFlagGuardOptions = {}
): CanActivateFn & CanMatchFn {
  return () => {
    const client = injectFlagsClient();
    const enabled = client.getBooleanValue(flagKey, options.defaultValue ?? false);
    if (enabled) {
      return true;
    }
    if (options.redirectTo) {
      const router = inject(Router);
      const tree: UrlTree = router.parseUrl(options.redirectTo);
      return tree;
    }
    return false;
  };
}

/**
 * Standalone structural directive rendering its template only when a boolean flag is enabled.
 * Usage: `<ng-container *featureFlag="'beta-panel'">...</ng-container>`
 */
@Directive({
  selector: "[featureFlag]",
  standalone: true,
})
export class FeatureFlagDirective {
  readonly featureFlag = input.required<string>();
  readonly featureFlagDefault = input<boolean>(false);

  private readonly templateRef = inject(TemplateRef<unknown>);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly client = injectFlagsClient();
  private readonly destroyRef = inject(DestroyRef);
  private readonly revision = signal(0);
  private hasView = false;

  constructor() {
    const unsub = this.client.on("change", () => {
      this.revision.update((n) => n + 1);
    });
    this.destroyRef.onDestroy(unsub);

    effect(() => {
      this.revision();
      const enabled = this.client.getBooleanValue(
        this.featureFlag(),
        this.featureFlagDefault()
      );
      if (enabled && !this.hasView) {
        this.viewContainer.createEmbeddedView(this.templateRef);
        this.hasView = true;
      } else if (!enabled && this.hasView) {
        this.viewContainer.clear();
        this.hasView = false;
      }
    });
  }
}
