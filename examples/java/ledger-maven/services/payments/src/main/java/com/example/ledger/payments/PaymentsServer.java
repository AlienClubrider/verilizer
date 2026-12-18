package com.example.ledger.payments;

import com.example.ledger.money.FeeSchedule;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/** Plain JDK HTTP server: GET /health, GET /quote?amount=1000&currency=EUR. */
public final class PaymentsServer {
  private PaymentsServer() {}

  public static void main(String[] args) throws IOException {
    int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
    QuoteService quotes = new QuoteService(new FeeSchedule(150, 25));
    HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
    server.createContext("/health", ex -> send(ex, 200, "{\"ok\":true}"));
    server.createContext("/quote", ex -> {
      Map<String, String> q = query(ex);
      try {
        long amount = Long.parseLong(q.getOrDefault("amount", ""));
        send(ex, 200, quotes.quote(amount, q.getOrDefault("currency", "EUR")).toJson());
      } catch (IllegalArgumentException e) {
        send(ex, 400, "{\"error\":\"" + e.getMessage().replace("\"", "'") + "\"}");
      }
    });
    server.start();
    System.out.println("{\"level\":\"info\",\"message\":\"payments listening\",\"port\":" + port + "}");
  }

  static Map<String, String> query(HttpExchange ex) {
    Map<String, String> out = new HashMap<>();
    String raw = ex.getRequestURI().getRawQuery();
    if (raw == null) return out;
    for (String pair : raw.split("&")) {
      int i = pair.indexOf('=');
      if (i > 0) out.put(pair.substring(0, i), URLDecoder.decode(pair.substring(i + 1), StandardCharsets.UTF_8));
    }
    return out;
  }

  static void send(HttpExchange ex, int status, String json) throws IOException {
    byte[] body = json.getBytes(StandardCharsets.UTF_8);
    ex.getResponseHeaders().set("Content-Type", "application/json");
    ex.sendResponseHeaders(status, body.length);
    try (OutputStream out = ex.getResponseBody()) {
      out.write(body);
    }
  }
}
