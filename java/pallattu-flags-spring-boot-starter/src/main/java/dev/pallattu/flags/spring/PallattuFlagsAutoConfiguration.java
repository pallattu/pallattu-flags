package dev.pallattu.flags.spring;

import dev.openfeature.sdk.Client;
import dev.openfeature.sdk.FeatureProvider;
import dev.openfeature.sdk.OpenFeatureAPI;
import dev.pallattu.flags.core.FlagsDocument;
import dev.pallattu.flags.core.FlagsDocumentJson;
import dev.pallattu.flags.core.PallattuFlagsClient;
import dev.pallattu.flags.openfeature.PallattuOpenFeatureProvider;
import io.micrometer.core.instrument.MeterRegistry;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.aspectj.lang.annotation.Aspect;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.io.Resource;
import org.springframework.core.io.ResourceLoader;
import org.springframework.security.core.context.SecurityContextHolder;

/**
 * Spring Boot AutoConfiguration for Pallattu Flags and OpenFeature.
 */
@AutoConfiguration
@EnableConfigurationProperties(PallattuFlagsProperties.class)
@ConditionalOnProperty(prefix = "pallattu.flags", name = "enabled", havingValue = "true", matchIfMissing = true)
public class PallattuFlagsAutoConfiguration {

  @Bean(destroyMethod = "close")
  @ConditionalOnMissingBean
  public PallattuFlagsClient pallattuFlagsClient(
      PallattuFlagsProperties properties,
      ResourceLoader resourceLoader
  ) throws IOException {
    PallattuFlagsClient.Builder builder = PallattuFlagsClient.builder()
        .pollInterval(properties.getPollInterval())
        .requestTimeout(properties.getRequestTimeout())
        .telemetryEnabled(properties.isTelemetryEnabled())
        .telemetryFlushInterval(properties.getTelemetryFlushInterval());

    if (properties.getLocalFile() != null && !properties.getLocalFile().isBlank()) {
      String json = readLocalConfig(properties.getLocalFile(), resourceLoader);
      FlagsDocument doc = FlagsDocumentJson.parse(json);
      builder.initialDocument(doc);
    }

    if (properties.getServerUrl() != null && !properties.getServerUrl().isBlank()) {
      builder.serverUrl(properties.getServerUrl());
      builder.apiKey(properties.getApiKey());
      if (properties.getSyncMode() != null) {
        builder.syncMode(properties.getSyncMode());
      }
    } else {
      builder.syncMode(PallattuFlagsClient.SyncMode.STATIC);
    }

    return builder.build();
  }

  @Bean
  @ConditionalOnMissingBean(FeatureProvider.class)
  public PallattuOpenFeatureProvider pallattuOpenFeatureProvider(PallattuFlagsClient client) {
    return new PallattuOpenFeatureProvider(client, false);
  }

  @Bean
  @ConditionalOnMissingBean
  public OpenFeatureAPI openFeatureAPI(
      PallattuFlagsProperties properties,
      FeatureProvider provider,
      ObjectProvider<PallattuFlagsMetricsHook> metricsHookProvider
  ) {
    OpenFeatureAPI api = OpenFeatureAPI.getInstance();
    if (properties.isRegisterGlobalOpenFeature()) {
      api.setProviderAndWait(provider);
      PallattuFlagsMetricsHook hook = metricsHookProvider.getIfAvailable();
      if (hook != null) {
        api.addHooks(hook);
      }
    }
    return api;
  }

  @Bean
  @ConditionalOnMissingBean
  public Client openFeatureClient(OpenFeatureAPI api) {
    return api.getClient();
  }

  @Configuration(proxyBeanMethods = false)
  @ConditionalOnClass(HealthIndicator.class)
  static class ActuatorConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public PallattuFlagsHealthIndicator pallattuFlagsHealthIndicator(PallattuFlagsClient client) {
      return new PallattuFlagsHealthIndicator(client);
    }
  }

  @Configuration(proxyBeanMethods = false)
  @ConditionalOnClass(MeterRegistry.class)
  @ConditionalOnBean(MeterRegistry.class)
  static class MetricsConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public PallattuFlagsMetricsHook pallattuFlagsMetricsHook(MeterRegistry registry) {
      return new PallattuFlagsMetricsHook(registry);
    }
  }

  @Configuration(proxyBeanMethods = false)
  @ConditionalOnClass(SecurityContextHolder.class)
  static class SecurityConfiguration {

    @Bean
    @ConditionalOnMissingBean(EvaluationContextResolver.class)
    public SpringSecurityContextResolver springSecurityContextResolver() {
      return new SpringSecurityContextResolver();
    }
  }

  @Configuration(proxyBeanMethods = false)
  @ConditionalOnClass(Aspect.class)
  static class AopConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public FeatureGateAspect featureGateAspect(
        Client client,
        ObjectProvider<EvaluationContextResolver> contextResolverProvider
    ) {
      return new FeatureGateAspect(client, contextResolverProvider);
    }
  }

  private static String readLocalConfig(String location, ResourceLoader resourceLoader)
      throws IOException {
    if (location.startsWith("classpath:") || location.startsWith("file:")) {
      Resource resource = resourceLoader.getResource(location);
      try (InputStream in = resource.getInputStream()) {
        return new String(in.readAllBytes(), StandardCharsets.UTF_8);
      }
    }
    return Files.readString(Path.of(location), StandardCharsets.UTF_8);
  }
}
