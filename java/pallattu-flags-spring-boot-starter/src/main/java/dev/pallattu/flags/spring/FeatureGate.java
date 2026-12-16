package dev.pallattu.flags.spring;

import java.lang.annotation.Documented;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * Guards a Spring bean method or class behind a boolean feature flag.
 */
@Target({ElementType.METHOD, ElementType.TYPE})
@Retention(RetentionPolicy.RUNTIME)
@Documented
public @interface FeatureGate {

  /** Flag key to evaluate. */
  String value();

  /** Fallback value used when the flag cannot be evaluated. */
  boolean defaultValue() default false;
}
