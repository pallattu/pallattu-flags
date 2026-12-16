package dev.pallattu.flags.core;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

class PallattuFlagsClientTest {

  private static String makeDocJson(String revision, boolean enabled) {
    return """
        {
          "schemaVersion": "1.0",
          "revision": "%s",
          "flags": {
            "new-checkout": {
              "type": "boolean",
              "state": "ENABLED",
              "variants": { "on": true, "off": false },
              "defaultVariant": "%s"
            }
          }
        }
        """.formatted(revision, enabled ? "on" : "off").replace("\n", " ");
  }

  @Test
  void pollsWithEtag304AndPreservesCacheOnError() throws Exception {
    AtomicInteger calls = new AtomicInteger(0);
    List<String> seenIfNoneMatch = new ArrayList<>();
    HttpServer server = HttpServer.create(new InetSocketAddress(0), 0);
    server.createContext("/api/v1/sync/flags", exchange -> {
      int n = calls.incrementAndGet();
      seenIfNoneMatch.add(exchange.getRequestHeaders().getFirst("If-None-Match"));
      if (n == 1) {
        byte[] body = makeDocJson("rev-1", true).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("ETag", "\"rev-1\"");
        exchange.sendResponseHeaders(200, body.length);
        try (OutputStream os = exchange.getResponseBody()) {
          os.write(body);
        }
      } else if (n == 2) {
        exchange.sendResponseHeaders(304, -1);
      } else {
        byte[] body = "err".getBytes(StandardCharsets.UTF_8);
        exchange.sendResponseHeaders(500, body.length);
        try (OutputStream os = exchange.getResponseBody()) {
          os.write(body);
        }
      }
      exchange.close();
    });
    server.start();

    try (PallattuFlagsClient client = PallattuFlagsClient.builder()
        .serverUrl("http://localhost:" + server.getAddress().getPort())
        .apiKey("srv_key")
        .syncMode(PallattuFlagsClient.SyncMode.POLLING)
        .autoStart(false)
        .build()) {
      List<Throwable> errors = new ArrayList<>();
      client.onError(errors::add);

      assertTrue(client.refresh());
      assertTrue(client.getBooleanValue("new-checkout", false, EvaluationContext.empty()));

      assertFalse(client.refresh());
      assertEquals("\"rev-1\"", seenIfNoneMatch.get(1));

      assertFalse(client.refresh());
      assertEquals(1, errors.size());
      assertTrue(client.getBooleanValue("new-checkout", false, EvaluationContext.empty()));
    } finally {
      server.stop(0);
    }
  }

  @Test
  void streamsLiveSnapshotsOverSse() throws Exception {
    CountDownLatch secondSent = new CountDownLatch(1);
    HttpServer server = HttpServer.create(new InetSocketAddress(0), 0);
    server.createContext("/api/v1/sync/stream", exchange -> {
      exchange.getResponseHeaders().add("Content-Type", "text/event-stream");
      exchange.sendResponseHeaders(200, 0);
      try (OutputStream os = exchange.getResponseBody()) {
        String e1 = "event: snapshot\nid: rev-1\ndata: " + makeDocJson("rev-1", false) + "\n\n";
        os.write(e1.getBytes(StandardCharsets.UTF_8));
        os.flush();
        Thread.sleep(60);
        String e2 = ": keepalive\n\nevent: snapshot\nid: rev-2\ndata: " + makeDocJson("rev-2", true) + "\n\n";
        os.write(e2.getBytes(StandardCharsets.UTF_8));
        os.flush();
        secondSent.await(2, TimeUnit.SECONDS);
      } catch (InterruptedException ignored) {
        Thread.currentThread().interrupt();
      }
    });
    server.start();

    try (PallattuFlagsClient client = PallattuFlagsClient.builder()
        .serverUrl("http://localhost:" + server.getAddress().getPort())
        .syncMode(PallattuFlagsClient.SyncMode.SSE)
        .build()) {
      CountDownLatch updatedToTrue = new CountDownLatch(1);
      client.onChange(evt -> {
        if ("rev-2".equals(evt.current().revision())) {
          updatedToTrue.countDown();
        }
      });
      client.ready().get(5, TimeUnit.SECONDS);
      assertTrue(updatedToTrue.await(5, TimeUnit.SECONDS));
      assertTrue(client.getBooleanValue("new-checkout", false, EvaluationContext.empty()));
    } finally {
      secondSent.countDown();
      server.stop(0);
    }
  }

  @Test
  void batchesEvaluationTelemetryAndRetriesOnFailure() throws Exception {
    AtomicInteger calls = new AtomicInteger(0);
    List<String> receivedBodies = new ArrayList<>();
    HttpServer server = HttpServer.create(new InetSocketAddress(0), 0);
    server.createContext("/api/v1/sync/telemetry", exchange -> {
      int n = calls.incrementAndGet();
      String reqBody = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
      if (n == 1) {
        exchange.sendResponseHeaders(503, -1);
      } else {
        receivedBodies.add(reqBody);
        byte[] ok = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
        exchange.sendResponseHeaders(202, ok.length);
        try (OutputStream os = exchange.getResponseBody()) {
          os.write(ok);
        }
      }
      exchange.close();
    });
    server.start();

    try (PallattuFlagsClient client = PallattuFlagsClient.builder()
        .serverUrl("http://localhost:" + server.getAddress().getPort())
        .apiKey("srv_tel")
        .syncMode(PallattuFlagsClient.SyncMode.STATIC)
        .initialDocument(FlagsDocumentJson.parse(makeDocJson("rev-tel", true)))
        .telemetryEnabled(true)
        .telemetryFlushInterval(Duration.ZERO)
        .build()) {
      assertTrue(client.getBooleanValue("new-checkout", false, EvaluationContext.empty()));
      assertTrue(client.getBooleanValue("new-checkout", false, EvaluationContext.empty()));

      assertFalse(client.flushTelemetry());
      assertTrue(receivedBodies.isEmpty());

      assertTrue(client.flushTelemetry());
      assertEquals(1, receivedBodies.size());
      Map<String, Object> parsed = SimpleJson.parseObject(receivedBodies.get(0));
      List<?> evals = (List<?>) parsed.get("evaluations");
      assertEquals(1, evals.size());
      @SuppressWarnings("unchecked")
      Map<String, Object> item = (Map<String, Object>) evals.get(0);
      assertEquals("new-checkout", item.get("flagKey"));
      assertEquals("on", item.get("variant"));
      assertEquals(2L, ((Number) item.get("count")).longValue());
    } finally {
      server.stop(0);
    }
  }
}
