package dev.pallattu.flags.spring;

/**
 * Thrown when a @FeatureGate protected operation is invoked while its flag is disabled.
 */
public class FeatureDisabledException extends RuntimeException {

  private final String flagKey;

  public FeatureDisabledException(String flagKey) {
    super("Feature flag \"" + flagKey + "\" is disabled.");
    this.flagKey = flagKey;
  }

  public String getFlagKey() {
    return flagKey;
  }
}
