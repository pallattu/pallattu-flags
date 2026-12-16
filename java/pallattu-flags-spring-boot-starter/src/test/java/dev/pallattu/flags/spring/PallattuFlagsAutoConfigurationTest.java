package dev.pallattu.flags.spring;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import dev.openfeature.sdk.Client;
import dev.pallattu.flags.core.PallattuFlagsClient;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.Status;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.EnableAspectJAutoProxy;

class PallattuFlagsAutoConfigurationTest {

  private final ApplicationContextRunner contextRunner = new ApplicationContextRunner()
      .withConfiguration(AutoConfigurations.of(PallattuFlagsAutoConfiguration.class))
      .withUserConfiguration(TestSupportConfig.class)
      .withPropertyValues("pallattu.flags.local-file=classpath:sample-flags.json");

  @Test
  void autoConfiguresClientHealthMetricsAndFeatureGate() {
    contextRunner.run(context -> {
      assertNotNull(context.getBean(PallattuFlagsClient.class));
      Client client = context.getBean(Client.class);
      assertTrue(client.getBooleanValue("beta-billing", false));

      PallattuFlagsHealthIndicator healthIndicator =
          context.getBean(PallattuFlagsHealthIndicator.class);
      Health health = healthIndicator.health();
      assertEquals(Status.UP, health.getStatus());
      assertEquals("rev-spring-1", health.getDetails().get("revision"));
      assertEquals(2, health.getDetails().get("flagCount"));

      SampleService service = context.getBean(SampleService.class);
      assertEquals("allowed", service.enabledAction());
      assertThrows(FeatureDisabledException.class, service::disabledAction);

      MeterRegistry registry = context.getBean(MeterRegistry.class);
      double count = registry.get("pallattu.flags.evaluations").counter().count();
      assertTrue(count >= 1.0);
    });
  }

  @Configuration
  @EnableAspectJAutoProxy
  static class TestSupportConfig {

    @Bean
    MeterRegistry meterRegistry() {
      return new SimpleMeterRegistry();
    }

    @Bean
    SampleService sampleService() {
      return new SampleService();
    }
  }

  static class SampleService {

    @FeatureGate("beta-billing")
    public String enabledAction() {
      return "allowed";
    }

    @FeatureGate("legacy-killswitch")
    public String disabledAction() {
      return "should-not-run";
    }
  }
}
