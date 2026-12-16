package dev.pallattu.flags.spring;

import dev.openfeature.sdk.EvaluationContext;

/**
 * Resolves a default OpenFeature EvaluationContext for the current execution scope.
 */
@FunctionalInterface
public interface EvaluationContextResolver {
  EvaluationContext resolve();
}
