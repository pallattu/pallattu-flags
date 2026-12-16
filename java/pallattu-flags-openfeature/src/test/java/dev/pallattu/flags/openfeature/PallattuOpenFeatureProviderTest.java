package dev.pallattu.flags.openfeature;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.openfeature.sdk.Client;
import dev.openfeature.sdk.ImmutableContext;
import dev.openfeature.sdk.OpenFeatureAPI;
import dev.openfeature.sdk.Value;
import dev.pallattu.flags.core.FlagsDocument;
import dev.pallattu.flags.core.FlagsDocumentJson;
import dev.pallattu.flags.core.PallattuFlagsClient;
import java.util.Map;
import org.junit.jupiter.api.Test;

class PallattuOpenFeatureProviderTest {

  @Test
  void evaluatesFlagsViaOpenFeatureApi() throws Exception {
    FlagsDocument doc = FlagsDocumentJson.parse("""
        {
          "schemaVersion": "1.0",
          "revision": "rev-of-1",
          "flags": {
            "new-checkout": {
              "type": "boolean",
              "state": "ENABLED",
              "variants": { "on": true, "off": false },
              "defaultVariant": "off",
              "rules": [
                {
                  "conditions": [{ "attribute": "plan", "operator": "eq", "value": "pro" }],
                  "variant": "on"
                }
              ]
            },
            "greeting": {
              "type": "string",
              "state": "ENABLED",
              "variants": { "hi": "Hello" },
              "defaultVariant": "hi"
            },
            "retries": {
              "type": "number",
              "state": "ENABLED",
              "variants": { "three": 3 },
              "defaultVariant": "three"
            },
            "theme": {
              "type": "object",
              "state": "ENABLED",
              "variants": { "dark": { "mode": "dark" } },
              "defaultVariant": "dark"
            }
          }
        }
        """);

    try (PallattuFlagsClient core = PallattuFlagsClient.builder().initialDocument(doc).build()) {
      PallattuOpenFeatureProvider provider = new PallattuOpenFeatureProvider(core);
      OpenFeatureAPI api = OpenFeatureAPI.getInstance();
      api.setProviderAndWait("java-of-test", provider);
      Client client = api.getClient("java-of-test");

      ImmutableContext ctx = new ImmutableContext("u-1", Map.of("plan", new Value("pro")));
      assertTrue(client.getBooleanValue("new-checkout", false, ctx));
      assertEquals("Hello", client.getStringValue("greeting", "Hi", ctx));
      assertEquals(3, client.getIntegerValue("retries", 1, ctx));
      assertEquals(3.0, client.getDoubleValue("retries", 1.0, ctx));
      assertEquals("dark", client.getObjectValue("theme", new Value(), ctx).asStructure().getValue("mode").asString());

      api.shutdown();
    }
  }
}
