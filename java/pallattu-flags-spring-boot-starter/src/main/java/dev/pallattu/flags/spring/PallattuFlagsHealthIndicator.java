package dev.pallattu.flags.spring;

import dev.pallattu.flags.core.FlagsDocument;
import dev.pallattu.flags.core.PallattuFlagsClient;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;

/**
 * Spring Boot Actuator HealthIndicator reporting loaded snapshot revision and flag count.
 */
public class PallattuFlagsHealthIndicator implements HealthIndicator {

  private final PallattuFlagsClient client;

  public PallattuFlagsHealthIndicator(PallattuFlagsClient client) {
    this.client = client;
  }

  @Override
  public Health health() {
    FlagsDocument snapshot = client.snapshot();
    if (snapshot == null) {
      return Health.outOfService()
          .withDetail("reason", "No flags snapshot loaded yet.")
          .build();
    }
    return Health.up()
        .withDetail("revision", snapshot.revision())
        .withDetail("flagCount", snapshot.flags().size())
        .build();
  }
}
