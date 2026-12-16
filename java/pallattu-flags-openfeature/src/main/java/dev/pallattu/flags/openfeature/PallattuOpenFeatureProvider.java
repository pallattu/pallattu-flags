package dev.pallattu.flags.openfeature;

import dev.openfeature.sdk.ErrorCode;
import dev.openfeature.sdk.EvaluationContext;
import dev.openfeature.sdk.EventProvider;
import dev.openfeature.sdk.ImmutableMetadata;
import dev.openfeature.sdk.Metadata;
import dev.openfeature.sdk.MutableStructure;
import dev.openfeature.sdk.ProviderEvaluation;
import dev.openfeature.sdk.ProviderEventDetails;
import dev.openfeature.sdk.Structure;
import dev.openfeature.sdk.Value;
import dev.pallattu.flags.core.EvaluationDetails;
import dev.pallattu.flags.core.PallattuFlagsClient;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

/**
 * OpenFeature Java EventProvider backed by PallattuFlagsClient.
 */
public final class PallattuOpenFeatureProvider extends EventProvider {

  private final PallattuFlagsClient client;
  private final boolean ownsClient;
  private Runnable unsubscribeChange;
  private Runnable unsubscribeError;

  public PallattuOpenFeatureProvider(PallattuFlagsClient client) {
    this(client, false);
  }

  public PallattuOpenFeatureProvider(PallattuFlagsClient client, boolean ownsClient) {
    this.client = Objects.requireNonNull(client, "client must not be null");
    this.ownsClient = ownsClient;
  }

  public PallattuFlagsClient client() {
    return client;
  }

  @Override
  public Metadata getMetadata() {
    return () -> "pallattu-flags-java-provider";
  }

  @Override
  public void initialize(EvaluationContext evaluationContext) throws Exception {
    this.unsubscribeChange = client.onChange(evt -> {
      List<String> keys = new ArrayList<>(evt.current().flags().keySet());
      emitProviderConfigurationChanged(
          ProviderEventDetails.builder()
              .flagsChanged(keys)
              .message("Flags updated to revision " + evt.current().revision())
              .build()
      );
    });
    this.unsubscribeError = client.onError(err ->
        emitProviderError(
            ProviderEventDetails.builder()
                .message(err.getMessage() == null ? err.toString() : err.getMessage())
                .build()
        )
    );
    client.start();
    client.ready().get(10, TimeUnit.SECONDS);
  }

  @Override
  public void shutdown() {
    if (unsubscribeChange != null) {
      unsubscribeChange.run();
      unsubscribeChange = null;
    }
    if (unsubscribeError != null) {
      unsubscribeError.run();
      unsubscribeError = null;
    }
    if (ownsClient) {
      client.close();
    }
  }

  @Override
  public ProviderEvaluation<Boolean> getBooleanEvaluation(
      String key, Boolean defaultValue, EvaluationContext ctx
  ) {
    boolean def = defaultValue != null && defaultValue;
    return toProviderEvaluation(client.evaluateBoolean(key, def, toCoreContext(ctx)));
  }

  @Override
  public ProviderEvaluation<String> getStringEvaluation(
      String key, String defaultValue, EvaluationContext ctx
  ) {
    return toProviderEvaluation(client.evaluateString(key, defaultValue, toCoreContext(ctx)));
  }

  @Override
  public ProviderEvaluation<Integer> getIntegerEvaluation(
      String key, Integer defaultValue, EvaluationContext ctx
  ) {
    int def = defaultValue == null ? 0 : defaultValue;
    return toProviderEvaluation(client.evaluateInteger(key, def, toCoreContext(ctx)));
  }

  @Override
  public ProviderEvaluation<Double> getDoubleEvaluation(
      String key, Double defaultValue, EvaluationContext ctx
  ) {
    double def = defaultValue == null ? 0.0 : defaultValue;
    return toProviderEvaluation(client.evaluateNumber(key, def, toCoreContext(ctx)));
  }

  @Override
  public ProviderEvaluation<Value> getObjectEvaluation(
      String key, Value defaultValue, EvaluationContext ctx
  ) {
    Object rawDefault = fromOpenFeatureValue(defaultValue);
    EvaluationDetails<Object> details = client.evaluateObject(key, rawDefault, toCoreContext(ctx));
    Value converted = toOpenFeatureValue(details.value());
    return toProviderEvaluation(new EvaluationDetails<>(
        details.flagKey(),
        converted,
        details.variant(),
        details.reason(),
        details.errorCode(),
        details.errorMessage(),
        details.flagMetadata()
    ));
  }

  private static <T> ProviderEvaluation<T> toProviderEvaluation(EvaluationDetails<T> details) {
    ProviderEvaluation.ProviderEvaluationBuilder<T> builder = ProviderEvaluation.<T>builder()
        .value(details.value())
        .variant(details.variant())
        .reason(details.reason().name())
        .errorCode(mapErrorCode(details.errorCode()))
        .errorMessage(details.errorMessage());

    if (!details.flagMetadata().isEmpty()) {
      ImmutableMetadata.ImmutableMetadataBuilder meta = ImmutableMetadata.builder();
      for (Map.Entry<String, Object> entry : details.flagMetadata().entrySet()) {
        Object val = entry.getValue();
        if (val instanceof String s) {
          meta.addString(entry.getKey(), s);
        } else if (val instanceof Boolean b) {
          meta.addBoolean(entry.getKey(), b);
        } else if (val instanceof Integer i) {
          meta.addInteger(entry.getKey(), i);
        } else if (val instanceof Long l) {
          if (l >= Integer.MIN_VALUE && l <= Integer.MAX_VALUE) {
            meta.addInteger(entry.getKey(), l.intValue());
          } else {
            meta.addDouble(entry.getKey(), l.doubleValue());
          }
        } else if (val instanceof Number n) {
          meta.addDouble(entry.getKey(), n.doubleValue());
        }
      }
      builder.flagMetadata(meta.build());
    }
    return builder.build();
  }

  private static ErrorCode mapErrorCode(dev.pallattu.flags.core.ErrorCode code) {
    if (code == null) {
      return null;
    }
    return switch (code) {
      case PROVIDER_NOT_READY -> ErrorCode.PROVIDER_NOT_READY;
      case FLAG_NOT_FOUND -> ErrorCode.FLAG_NOT_FOUND;
      case PARSE_ERROR -> ErrorCode.PARSE_ERROR;
      case TYPE_MISMATCH -> ErrorCode.TYPE_MISMATCH;
      case GENERAL -> ErrorCode.GENERAL;
    };
  }

  public static dev.pallattu.flags.core.EvaluationContext toCoreContext(EvaluationContext ctx) {
    if (ctx == null) {
      return dev.pallattu.flags.core.EvaluationContext.empty();
    }
    Map<String, Object> attrs = new LinkedHashMap<>();
    for (String key : ctx.keySet()) {
      attrs.put(key, fromOpenFeatureValue(ctx.getValue(key)));
    }
    return new dev.pallattu.flags.core.EvaluationContext(ctx.getTargetingKey(), attrs);
  }

  private static Object fromOpenFeatureValue(Value val) {
    if (val == null || val.isNull()) {
      return null;
    }
    if (val.isBoolean()) {
      return val.asBoolean();
    }
    if (val.isString()) {
      return val.asString();
    }
    if (val.isNumber()) {
      return val.asObject();
    }
    if (val.isInstant()) {
      return val.asInstant().toString();
    }
    if (val.isList()) {
      List<Object> out = new ArrayList<>();
      for (Value item : val.asList()) {
        out.add(fromOpenFeatureValue(item));
      }
      return out;
    }
    if (val.isStructure()) {
      return fromStructure(val.asStructure());
    }
    return val.asObject();
  }

  private static Map<String, Object> fromStructure(Structure structure) {
    Map<String, Object> out = new LinkedHashMap<>();
    for (String key : structure.keySet()) {
      out.put(key, fromOpenFeatureValue(structure.getValue(key)));
    }
    return out;
  }

  private static Value toOpenFeatureValue(Object raw) {
    if (raw == null) {
      return new Value();
    }
    if (raw instanceof Value v) {
      return v;
    }
    if (raw instanceof Boolean b) {
      return new Value(b);
    }
    if (raw instanceof String s) {
      return new Value(s);
    }
    if (raw instanceof Integer i) {
      return new Value(i);
    }
    if (raw instanceof Long l) {
      return l >= Integer.MIN_VALUE && l <= Integer.MAX_VALUE
          ? new Value(l.intValue())
          : new Value(l.doubleValue());
    }
    if (raw instanceof Number n) {
      return new Value(n.doubleValue());
    }
    if (raw instanceof List<?> list) {
      List<Value> values = new ArrayList<>(list.size());
      for (Object item : list) {
        values.add(toOpenFeatureValue(item));
      }
      return new Value(values);
    }
    if (raw instanceof Map<?, ?> map) {
      MutableStructure structure = new MutableStructure();
      for (Map.Entry<?, ?> entry : map.entrySet()) {
        structure.add(String.valueOf(entry.getKey()), toOpenFeatureValue(entry.getValue()));
      }
      return new Value(structure);
    }
    return new Value(String.valueOf(raw));
  }
}
