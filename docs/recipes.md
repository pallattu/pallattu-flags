# Pallattu Flags Recipes

Copy-pasteable integration patterns across Spring Boot, pure Java 17, Node.js, React, Angular, and self-hosted infrastructure.

## 1. Spring Boot Auto-Configuration & `@FeatureGate`

Add the starter to your Spring Boot 3 `pom.xml`:

```xml
<dependency>
  <groupId>dev.pallattu</groupId>
  <artifactId>pallattu-flags-spring-boot-starter</artifactId>
  <version>0.1.0</version>
</dependency>
```

Configure `application.yml`:

```yaml
pallattu:
  flags:
    server-url: https://flags.internal
    api-key: ${PALLATTU_SERVER_KEY}
    sync-mode: SSE
```

Inject OpenFeature `Client` or guard methods with `@FeatureGate`:

```java
@Service
public class BillingService {
  private final Client flags;

  public BillingService(Client flags) {
    this.flags = flags;
  }

  public boolean canUseNewCheckout(String userId, String plan) {
    ImmutableContext ctx = new ImmutableContext(userId, Map.of("plan", new Value(plan)));
    return flags.getBooleanValue("new-checkout", false, ctx);
  }

  @FeatureGate("ai-invoice-summary")
  public InvoiceSummary generateSummary(String invoiceId) {
    return buildSummary(invoiceId);
  }
}
```

## 2. Pure Java 17 Zero-Dependency Engine

Use `pallattu-flags-core` with zero third-party runtime jars:

```java
try (PallattuFlagsClient client = PallattuFlagsClient.builder()
    .serverUrl("https://flags.internal")
    .apiKey(System.getenv("PALLATTU_SERVER_KEY"))
    .syncMode(PallattuFlagsClient.SyncMode.SSE)
    .build()) {
  client.ready().get();
  EvaluationContext ctx = EvaluationContext.builder()
      .targetingKey("user-42")
      .put("plan", "enterprise")
      .build();
  boolean enabled = client.getBooleanValue("new-checkout", false, ctx);
}
```

## 3. Node.js & OpenFeature Server Provider

```ts
import { OpenFeature } from "@openfeature/server-sdk";
import { PallattuServerProvider } from "@pallattu/flags-openfeature-server";

await OpenFeature.setProviderAndWait(
  new PallattuServerProvider({
    serverUrl: process.env.PALLATTU_SERVER_URL,
    apiKey: process.env.PALLATTU_SERVER_KEY,
    syncMode: "sse"
  })
);

const flags = OpenFeature.getClient();
const enabled = await flags.getBooleanValue("new-checkout", false, {
  targetingKey: "user-123",
  plan: "pro"
});
```

## 4. React SPA via OFREP (`@pallattu/flags-react`)

Browser clients evaluate via `/ofrep/v1/evaluate/flags` so raw targeting rules never leave the server:

```tsx
import { FlagsProvider, useBooleanFlag, useStringFlag } from "@pallattu/flags-react";

export function App() {
  return (
    <FlagsProvider
      options={{
        serverUrl: "https://flags.example.com",
        apiKey: "cli_public_client_key",
        context: { targetingKey: "user-123", plan: "pro" },
        syncMode: "sse"
      }}
    >
      <CheckoutView />
    </FlagsProvider>
  );
}

function CheckoutView() {
  const express = useBooleanFlag("new-checkout", false);
  const label = useStringFlag("checkout-label", "Checkout");
  return <button>{express ? `Express: ${label}` : label}</button>;
}
```

## 5. Angular Signals, Directive & Route Guard (`@pallattu/flags-angular`)

```ts
// app.config.ts
export const appConfig: ApplicationConfig = {
  providers: [
    provideFeatureFlags({
      serverUrl: "https://flags.example.com",
      apiKey: "cli_public_client_key",
      context: { targetingKey: "user-123", plan: "pro" },
      syncMode: "sse"
    })
  ]
};
```

In components and routes:

```ts
const betaEnabled = injectBooleanFlag("beta-portal", false);
// Route guard:
{ path: "beta", canActivate: [createFeatureFlagGuard("beta-portal", { redirectTo: "/" })], component: BetaComponent }
```

## 6. Deterministic Percentage Rollouts & Custom `bucketBy`

Rollouts hash `"${salt}:${bucketKey}"` with MurmurHash3 x86 32-bit (seed `0`) modulo `100000`:

```json
{
  "rollout": {
    "salt": "checkout-v2",
    "bucketBy": "org.id",
    "allocations": [
      { "variant": "control", "weight": 50000 },
      { "variant": "treatment", "weight": 50000 }
    ]
  }
}
```

## 7. Type-Safe Codegen CLI & GitOps Diffing

```sh
npx pallattu-flags validate spec/flags.json
npx pallattu-flags generate --lang ts --input spec/flags.json --out src/flags.generated.ts
npx pallattu-flags generate --lang java --input spec/flags.json --out src/main/java/AppFlags.java
npx pallattu-flags diff env/dev.json env/prod.json --json
```

## 8. Self-Hosting with PostgreSQL, RBAC & Static Snapshots

```sh
STORAGE_TYPE=postgres \
DATABASE_URL=postgres://postgres:postgres@db:5432/pallattu_flags \
ADMIN_TOKENS='{"tok_view":"viewer","tok_edit":"editor","tok_adm":"admin"}' \
SNAPSHOT_OUT_DIR=/var/www/snapshots \
node server/dist/index.js
```
