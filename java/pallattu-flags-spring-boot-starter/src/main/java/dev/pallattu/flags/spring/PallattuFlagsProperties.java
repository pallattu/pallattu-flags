package dev.pallattu.flags.spring;

import dev.pallattu.flags.core.PallattuFlagsClient;
import java.time.Duration;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Configuration properties for Pallattu Flags Spring Boot integration.
 */
@ConfigurationProperties(prefix = "pallattu.flags")
public class PallattuFlagsProperties {

  private boolean enabled = true;
  private String serverUrl;
  private String apiKey;
  private PallattuFlagsClient.SyncMode syncMode;
  private String localFile;
  private Duration pollInterval = Duration.ofSeconds(30);
  private Duration requestTimeout = Duration.ofSeconds(5);
  private boolean telemetryEnabled = false;
  private Duration telemetryFlushInterval = Duration.ofSeconds(30);
  private boolean registerGlobalOpenFeature = true;

  public boolean isEnabled() {
    return enabled;
  }

  public void setEnabled(boolean enabled) {
    this.enabled = enabled;
  }

  public String getServerUrl() {
    return serverUrl;
  }

  public void setServerUrl(String serverUrl) {
    this.serverUrl = serverUrl;
  }

  public String getApiKey() {
    return apiKey;
  }

  public void setApiKey(String apiKey) {
    this.apiKey = apiKey;
  }

  public PallattuFlagsClient.SyncMode getSyncMode() {
    return syncMode;
  }

  public void setSyncMode(PallattuFlagsClient.SyncMode syncMode) {
    this.syncMode = syncMode;
  }

  public String getLocalFile() {
    return localFile;
  }

  public void setLocalFile(String localFile) {
    this.localFile = localFile;
  }

  public Duration getPollInterval() {
    return pollInterval;
  }

  public void setPollInterval(Duration pollInterval) {
    this.pollInterval = pollInterval;
  }

  public Duration getRequestTimeout() {
    return requestTimeout;
  }

  public void setRequestTimeout(Duration requestTimeout) {
    this.requestTimeout = requestTimeout;
  }

  public boolean isTelemetryEnabled() {
    return telemetryEnabled;
  }

  public void setTelemetryEnabled(boolean telemetryEnabled) {
    this.telemetryEnabled = telemetryEnabled;
  }

  public Duration getTelemetryFlushInterval() {
    return telemetryFlushInterval;
  }

  public void setTelemetryFlushInterval(Duration telemetryFlushInterval) {
    this.telemetryFlushInterval = telemetryFlushInterval;
  }

  public boolean isRegisterGlobalOpenFeature() {
    return registerGlobalOpenFeature;
  }

  public void setRegisterGlobalOpenFeature(boolean registerGlobalOpenFeature) {
    this.registerGlobalOpenFeature = registerGlobalOpenFeature;
  }
}
