package dev.pallattu.flags.core;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.LongAdder;
import java.util.function.Consumer;

/**
 * Thread-safe zero-dependency Java 17+ feature flag client supporting static,
 * HTTP ETag polling, and Server-Sent Events (SSE) synchronization.
 */
public final class PallattuFlagsClient implements AutoCloseable {

  public enum SyncMode {
    STATIC,
    POLLING,
    SSE
  }

  public record ChangeEvent(FlagsDocument previous, FlagsDocument current) {}

  private final String serverUrl;
  private final String apiKey;
  private final SyncMode syncMode;
  private final Duration pollInterval;
  private final Duration requestTimeout;
  private final Duration reconnectBaseDelay;
  private final Duration reconnectMaxDelay;
  private final boolean telemetryEnabled;
  private final Duration telemetryFlushInterval;
  private final HttpClient httpClient;

  private final AtomicReference<FlagEvaluator> evaluatorRef = new AtomicReference<>();
  private final AtomicReference<String> etagRef = new AtomicReference<>();
  private final AtomicBoolean started = new AtomicBoolean(false);
  private final AtomicBoolean closed = new AtomicBoolean(false);
  private final CompletableFuture<Void> readyFuture = new CompletableFuture<>();
  private final ConcurrentHashMap<String, LongAdder> telemetryCounts = new ConcurrentHashMap<>();

  private final List<Consumer<ChangeEvent>> changeListeners = new CopyOnWriteArrayList<>();
  private final List<Consumer<Throwable>> errorListeners = new CopyOnWriteArrayList<>();

  private ScheduledExecutorService scheduler;
  private ScheduledExecutorService telemetryScheduler;
  private Thread sseThread;

  private PallattuFlagsClient(Builder builder) {
    this.serverUrl = builder.serverUrl == null ? null : builder.serverUrl.replaceAll("/+$", "");
    this.apiKey = builder.apiKey;
    this.syncMode = builder.syncMode != null
        ? builder.syncMode
        : (this.serverUrl != null ? SyncMode.POLLING : SyncMode.STATIC);
    this.pollInterval = builder.pollInterval;
    this.requestTimeout = builder.requestTimeout;
    this.reconnectBaseDelay = builder.reconnectBaseDelay;
    this.reconnectMaxDelay = builder.reconnectMaxDelay;
    this.telemetryEnabled = builder.telemetryEnabled;
    this.telemetryFlushInterval = builder.telemetryFlushInterval;
    this.httpClient = builder.httpClient != null
        ? builder.httpClient
        : HttpClient.newBuilder().connectTimeout(this.requestTimeout).build();

    if (builder.initialDocument != null) {
      this.evaluatorRef.set(new FlagEvaluator(builder.initialDocument));
      this.etagRef.set(builder.initialDocument.revision());
      this.readyFuture.complete(null);
    } else if (this.syncMode == SyncMode.STATIC) {
      this.readyFuture.complete(null);
    }

    if (this.syncMode != SyncMode.STATIC && builder.autoStart) {
      start();
    }
  }

  public static Builder builder() {
    return new Builder();
  }

  public CompletableFuture<Void> ready() {
    return readyFuture;
  }

  public void start() {
    if (closed.get() || syncMode == SyncMode.STATIC || !started.compareAndSet(false, true)) {
      return;
    }
    if (serverUrl == null || serverUrl.isEmpty()) {
      emitError(new IllegalStateException("serverUrl is required when syncMode is not STATIC."));
      readyFuture.complete(null);
      return;
    }
    if (syncMode == SyncMode.POLLING) {
      this.scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "pallattu-flags-poll");
        t.setDaemon(true);
        return t;
      });
      this.scheduler.scheduleWithFixedDelay(
          () -> {
            if (!closed.get()) {
              refresh();
            }
          },
          0,
          pollInterval.toMillis(),
          TimeUnit.MILLISECONDS
      );
    } else if (syncMode == SyncMode.SSE) {
      this.sseThread = new Thread(this::runSseLoop, "pallattu-flags-sse");
      this.sseThread.setDaemon(true);
      this.sseThread.start();
    }
    if (telemetryEnabled && telemetryFlushInterval.toMillis() > 0) {
      this.telemetryScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "pallattu-flags-telemetry");
        t.setDaemon(true);
        return t;
      });
      long intervalMs = telemetryFlushInterval.toMillis();
      this.telemetryScheduler.scheduleWithFixedDelay(
          () -> {
            if (!closed.get()) {
              flushTelemetry();
            }
          },
          intervalMs,
          intervalMs,
          TimeUnit.MILLISECONDS
      );
    }
  }

  public boolean refresh() {
    if (serverUrl == null || closed.get()) {
      return false;
    }
    try {
      HttpRequest.Builder req = HttpRequest.newBuilder()
          .uri(URI.create(serverUrl + "/api/v1/sync/flags"))
          .timeout(requestTimeout)
          .header("Accept", "application/json")
          .GET();
      if (apiKey != null && !apiKey.isEmpty()) {
        req.header("Authorization", "Bearer " + apiKey);
      }
      String etag = etagRef.get();
      if (etag != null && !etag.isEmpty()) {
        req.header("If-None-Match", "\"" + etag + "\"");
      }

      HttpResponse<String> response = httpClient.send(
          req.build(),
          HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8)
      );

      if (response.statusCode() == 304) {
        return false;
      }
      if (response.statusCode() < 200 || response.statusCode() >= 300) {
        throw new IOException("Sync failed with HTTP " + response.statusCode());
      }

      FlagsDocument doc = FlagsDocumentJson.parse(response.body());
      updateDocument(doc);
      response.headers().firstValue("etag").ifPresent(header ->
          etagRef.set(header.replaceAll("^\"|\"$", ""))
      );
      return true;
    } catch (Exception ex) {
      emitError(ex);
      return false;
    } finally {
      readyFuture.complete(null);
    }
  }

  public void updateDocument(FlagsDocument document) {
    Objects.requireNonNull(document, "document must not be null");
    FlagEvaluator current = evaluatorRef.get();
    FlagsDocument previous = current == null ? null : current.document();
    if (current == null) {
      evaluatorRef.set(new FlagEvaluator(document));
    } else {
      current.setDocument(document);
    }
    etagRef.set(document.revision());
    readyFuture.complete(null);

    if (previous == null || !Objects.equals(previous.revision(), document.revision())) {
      ChangeEvent event = new ChangeEvent(previous, document);
      for (Consumer<ChangeEvent> listener : changeListeners) {
        listener.accept(event);
      }
    }
  }

  public FlagsDocument snapshot() {
    FlagEvaluator eval = evaluatorRef.get();
    return eval == null ? null : eval.document();
  }

  public Runnable onChange(Consumer<ChangeEvent> listener) {
    changeListeners.add(listener);
    return () -> changeListeners.remove(listener);
  }

  public Runnable onError(Consumer<Throwable> listener) {
    errorListeners.add(listener);
    return () -> errorListeners.remove(listener);
  }

  public EvaluationDetails<Boolean> evaluateBoolean(
      String flagKey, boolean defaultValue, EvaluationContext context
  ) {
    FlagEvaluator eval = evaluatorRef.get();
    if (eval == null) {
      return notReady(flagKey, defaultValue);
    }
    EvaluationDetails<Boolean> res = eval.evaluateBoolean(flagKey, defaultValue, context);
    recordTelemetry(res);
    return res;
  }

  public EvaluationDetails<String> evaluateString(
      String flagKey, String defaultValue, EvaluationContext context
  ) {
    FlagEvaluator eval = evaluatorRef.get();
    if (eval == null) {
      return notReady(flagKey, defaultValue);
    }
    EvaluationDetails<String> res = eval.evaluateString(flagKey, defaultValue, context);
    recordTelemetry(res);
    return res;
  }

  public EvaluationDetails<Double> evaluateNumber(
      String flagKey, double defaultValue, EvaluationContext context
  ) {
    FlagEvaluator eval = evaluatorRef.get();
    if (eval == null) {
      return notReady(flagKey, defaultValue);
    }
    EvaluationDetails<Double> res = eval.evaluateNumber(flagKey, defaultValue, context);
    recordTelemetry(res);
    return res;
  }

  public EvaluationDetails<Integer> evaluateInteger(
      String flagKey, int defaultValue, EvaluationContext context
  ) {
    FlagEvaluator eval = evaluatorRef.get();
    if (eval == null) {
      return notReady(flagKey, defaultValue);
    }
    EvaluationDetails<Integer> res = eval.evaluateInteger(flagKey, defaultValue, context);
    recordTelemetry(res);
    return res;
  }

  public EvaluationDetails<Object> evaluateObject(
      String flagKey, Object defaultValue, EvaluationContext context
  ) {
    FlagEvaluator eval = evaluatorRef.get();
    if (eval == null) {
      return notReady(flagKey, defaultValue);
    }
    EvaluationDetails<Object> res = eval.evaluateObject(flagKey, defaultValue, context);
    recordTelemetry(res);
    return res;
  }

  public boolean flushTelemetry() {
    if (serverUrl == null || serverUrl.isEmpty() || telemetryCounts.isEmpty()) {
      return false;
    }
    Map<String, Long> snapshot = new LinkedHashMap<>();
    for (String key : telemetryCounts.keySet()) {
      LongAdder adder = telemetryCounts.get(key);
      if (adder != null) {
        long count = adder.sumThenReset();
        if (count > 0) {
          snapshot.put(key, count);
        }
      }
    }
    if (snapshot.isEmpty()) {
      return false;
    }

    List<Map<String, Object>> items = new ArrayList<>(snapshot.size());
    for (Map.Entry<String, Long> entry : snapshot.entrySet()) {
      int sep = entry.getKey().indexOf('\0');
      if (sep <= 0) {
        continue;
      }
      Map<String, Object> item = new LinkedHashMap<>();
      item.put("flagKey", entry.getKey().substring(0, sep));
      item.put("variant", entry.getKey().substring(sep + 1));
      item.put("count", entry.getValue());
      items.add(item);
    }

    try {
      String body = SimpleJson.stringify(Map.of("evaluations", items));
      HttpRequest.Builder req = HttpRequest.newBuilder()
          .uri(URI.create(serverUrl + "/api/v1/sync/telemetry"))
          .timeout(requestTimeout)
          .header("Content-Type", "application/json")
          .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8));
      if (apiKey != null && !apiKey.isEmpty()) {
        req.header("Authorization", "Bearer " + apiKey);
      }
      HttpResponse<String> response = httpClient.send(
          req.build(),
          HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8)
      );
      if (response.statusCode() < 200 || response.statusCode() >= 300) {
        restoreTelemetry(snapshot);
        return false;
      }
      return true;
    } catch (Exception ex) {
      restoreTelemetry(snapshot);
      return false;
    }
  }

  private void recordTelemetry(EvaluationDetails<?> details) {
    if (!telemetryEnabled || details.variant() == null) {
      return;
    }
    String key = details.flagKey() + "\0" + details.variant();
    if (!telemetryCounts.containsKey(key) && telemetryCounts.size() >= 10_000) {
      return;
    }
    telemetryCounts.computeIfAbsent(key, ignored -> new LongAdder()).increment();
  }

  private void restoreTelemetry(Map<String, Long> snapshot) {
    for (Map.Entry<String, Long> entry : snapshot.entrySet()) {
      if (!telemetryCounts.containsKey(entry.getKey()) && telemetryCounts.size() >= 10_000) {
        continue;
      }
      telemetryCounts.computeIfAbsent(entry.getKey(), ignored -> new LongAdder()).add(entry.getValue());
    }
  }

  public boolean getBooleanValue(String flagKey, boolean defaultValue, EvaluationContext context) {
    return evaluateBoolean(flagKey, defaultValue, context).value();
  }

  public String getStringValue(String flagKey, String defaultValue, EvaluationContext context) {
    return evaluateString(flagKey, defaultValue, context).value();
  }

  public double getDoubleValue(String flagKey, double defaultValue, EvaluationContext context) {
    return evaluateNumber(flagKey, defaultValue, context).value();
  }

  public int getIntegerValue(String flagKey, int defaultValue, EvaluationContext context) {
    return evaluateInteger(flagKey, defaultValue, context).value();
  }

  public Object getObjectValue(String flagKey, Object defaultValue, EvaluationContext context) {
    return evaluateObject(flagKey, defaultValue, context).value();
  }

  private static <T> EvaluationDetails<T> notReady(String flagKey, T defaultValue) {
    return new EvaluationDetails<>(
        flagKey,
        defaultValue,
        null,
        EvaluationReason.ERROR,
        ErrorCode.PROVIDER_NOT_READY,
        "Flags snapshot is not loaded yet.",
        Map.of()
    );
  }

  private void emitError(Throwable error) {
    for (Consumer<Throwable> listener : errorListeners) {
      listener.accept(error);
    }
  }

  private void runSseLoop() {
    int attempts = 0;
    while (!closed.get()) {
      try {
        HttpRequest.Builder req = HttpRequest.newBuilder()
            .uri(URI.create(serverUrl + "/api/v1/sync/stream"))
            .timeout(Duration.ofMinutes(15))
            .header("Accept", "text/event-stream")
            .GET();
        if (apiKey != null && !apiKey.isEmpty()) {
          req.header("Authorization", "Bearer " + apiKey);
        }
        String etag = etagRef.get();
        if (etag != null && !etag.isEmpty()) {
          req.header("Last-Event-ID", etag);
        }

        HttpResponse<InputStream> response = httpClient.send(
            req.build(),
            HttpResponse.BodyHandlers.ofInputStream()
        );
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
          throw new IOException("SSE stream failed with HTTP " + response.statusCode());
        }

        attempts = 0;
        consumeSseStream(response.body());
      } catch (Exception ex) {
        if (!closed.get()) {
          emitError(ex);
        }
        readyFuture.complete(null);
      }

      if (closed.get()) {
        break;
      }

      long delayMs = Math.min(
          reconnectMaxDelay.toMillis(),
          reconnectBaseDelay.toMillis() * (1L << Math.min(attempts, 10))
      );
      attempts++;
      try {
        Thread.sleep(delayMs);
      } catch (InterruptedException ignored) {
        Thread.currentThread().interrupt();
        break;
      }
    }
  }

  private void consumeSseStream(InputStream body) throws IOException {
    try (BufferedReader reader = new BufferedReader(new InputStreamReader(body, StandardCharsets.UTF_8))) {
      String eventName = "message";
      StringBuilder dataBuf = new StringBuilder();
      String line;
      while (!closed.get() && (line = reader.readLine()) != null) {
        if (line.isEmpty()) {
          if (dataBuf.length() > 0) {
            if ("snapshot".equals(eventName) || "message".equals(eventName)) {
              try {
                FlagsDocument doc = FlagsDocumentJson.parse(dataBuf.toString());
                updateDocument(doc);
              } catch (Exception ex) {
                emitError(ex);
                readyFuture.complete(null);
              }
            }
            dataBuf.setLength(0);
          }
          eventName = "message";
        } else if (line.startsWith(":")) {
          // Keepalive comment
        } else if (line.startsWith("event:")) {
          eventName = line.substring(6).trim();
        } else if (line.startsWith("data:")) {
          if (dataBuf.length() > 0) {
            dataBuf.append('\n');
          }
          dataBuf.append(line.substring(5).stripLeading());
        }
      }
    }
  }

  @Override
  public void close() {
    if (telemetryEnabled && !telemetryCounts.isEmpty()) {
      flushTelemetry();
    }
    closed.set(true);
    if (scheduler != null) {
      scheduler.shutdownNow();
    }
    if (telemetryScheduler != null) {
      telemetryScheduler.shutdownNow();
    }
    if (sseThread != null) {
      sseThread.interrupt();
    }
    readyFuture.complete(null);
  }

  public static final class Builder {
    private FlagsDocument initialDocument;
    private String serverUrl;
    private String apiKey;
    private SyncMode syncMode;
    private Duration pollInterval = Duration.ofSeconds(30);
    private Duration requestTimeout = Duration.ofSeconds(5);
    private Duration reconnectBaseDelay = Duration.ofSeconds(1);
    private Duration reconnectMaxDelay = Duration.ofSeconds(30);
    private boolean telemetryEnabled = false;
    private Duration telemetryFlushInterval = Duration.ofSeconds(30);
    private HttpClient httpClient;
    private boolean autoStart = true;

    public Builder initialDocument(FlagsDocument initialDocument) {
      this.initialDocument = initialDocument;
      return this;
    }

    public Builder serverUrl(String serverUrl) {
      this.serverUrl = serverUrl;
      return this;
    }

    public Builder apiKey(String apiKey) {
      this.apiKey = apiKey;
      return this;
    }

    public Builder syncMode(SyncMode syncMode) {
      this.syncMode = syncMode;
      return this;
    }

    public Builder pollInterval(Duration pollInterval) {
      this.pollInterval = pollInterval;
      return this;
    }

    public Builder requestTimeout(Duration requestTimeout) {
      this.requestTimeout = requestTimeout;
      return this;
    }

    public Builder reconnectBaseDelay(Duration reconnectBaseDelay) {
      this.reconnectBaseDelay = reconnectBaseDelay;
      return this;
    }

    public Builder reconnectMaxDelay(Duration reconnectMaxDelay) {
      this.reconnectMaxDelay = reconnectMaxDelay;
      return this;
    }

    public Builder httpClient(HttpClient httpClient) {
      this.httpClient = httpClient;
      return this;
    }

    public Builder autoStart(boolean autoStart) {
      this.autoStart = autoStart;
      return this;
    }

    public Builder telemetryEnabled(boolean telemetryEnabled) {
      this.telemetryEnabled = telemetryEnabled;
      return this;
    }

    public Builder telemetryFlushInterval(Duration telemetryFlushInterval) {
      this.telemetryFlushInterval = telemetryFlushInterval;
      return this;
    }

    public PallattuFlagsClient build() {
      return new PallattuFlagsClient(this);
    }
  }
}
