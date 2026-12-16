package dev.pallattu.flags.spring;

import dev.openfeature.sdk.FlagEvaluationDetails;
import dev.openfeature.sdk.Hook;
import dev.openfeature.sdk.HookContext;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import java.util.Map;

/**
 * OpenFeature Hook recording Micrometer evaluation counters.
 */
public class PallattuFlagsMetricsHook implements Hook<Object> {

  private final MeterRegistry meterRegistry;

  public PallattuFlagsMetricsHook(MeterRegistry meterRegistry) {
    this.meterRegistry = meterRegistry;
  }

  @Override
  public void after(
      HookContext<Object> ctx,
      FlagEvaluationDetails<Object> details,
      Map<String, Object> hints
  ) {
    String reason = details.getReason() == null ? "UNKNOWN" : details.getReason();
    String variant = details.getVariant() == null ? "none" : details.getVariant();
    Counter.builder("pallattu.flags.evaluations")
        .tag("flag", ctx.getFlagKey())
        .tag("reason", reason)
        .tag("variant", variant)
        .register(meterRegistry)
        .increment();
  }

  @Override
  public void error(HookContext<Object> ctx, Exception error, Map<String, Object> hints) {
    Counter.builder("pallattu.flags.evaluations")
        .tag("flag", ctx.getFlagKey())
        .tag("reason", "ERROR")
        .tag("variant", "none")
        .register(meterRegistry)
        .increment();
  }
}
