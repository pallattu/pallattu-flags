package dev.pallattu.flags.spring;

import dev.openfeature.sdk.Client;
import dev.openfeature.sdk.EvaluationContext;
import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.springframework.beans.factory.ObjectProvider;

/**
 * Enforces @FeatureGate annotations using the configured OpenFeature Client.
 */
@Aspect
public class FeatureGateAspect {

  private final Client openFeatureClient;
  private final EvaluationContextResolver contextResolver;

  public FeatureGateAspect(
      Client openFeatureClient,
      ObjectProvider<EvaluationContextResolver> contextResolverProvider
  ) {
    this.openFeatureClient = openFeatureClient;
    this.contextResolver = contextResolverProvider.getIfAvailable();
  }

  @Around("@annotation(featureGate)")
  public Object aroundMethod(ProceedingJoinPoint joinPoint, FeatureGate featureGate) throws Throwable {
    return enforce(joinPoint, featureGate);
  }

  @Around("@within(featureGate) && !@annotation(dev.pallattu.flags.spring.FeatureGate)")
  public Object aroundType(ProceedingJoinPoint joinPoint, FeatureGate featureGate) throws Throwable {
    return enforce(joinPoint, featureGate);
  }

  private Object enforce(ProceedingJoinPoint joinPoint, FeatureGate gate) throws Throwable {
    EvaluationContext ctx = contextResolver == null ? null : contextResolver.resolve();
    boolean enabled = ctx == null
        ? openFeatureClient.getBooleanValue(gate.value(), gate.defaultValue())
        : openFeatureClient.getBooleanValue(gate.value(), gate.defaultValue(), ctx);
    if (!enabled) {
      throw new FeatureDisabledException(gate.value());
    }
    return joinPoint.proceed();
  }
}
