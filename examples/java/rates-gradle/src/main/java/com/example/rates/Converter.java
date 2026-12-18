package com.example.rates;

import java.util.Map;

/** Converts amounts with mid-market rates (per 1 EUR) plus a spread. */
public class Converter {
  private final Map<String, Double> perEuro;
  private final double spread;

  public Converter(Map<String, Double> perEuro, double spread) {
    this.perEuro = perEuro;
    this.spread = spread;
  }

  public long convert(Conversion c) {
    return switch (c) {
      case Conversion.Spot(String from, String to, long cents) -> apply(from, to, cents, spread);
      case Conversion.Forward(String from, String to, long cents, int days) -> apply(from, to, cents, spread + days * 0.0001);
    };
  }

  private long apply(String from, String to, long cents, double margin) {
    double rate = rate(to) / rate(from);
    return Math.round(cents * rate * (1 - margin));
  }

  private double rate(String currency) {
    Double r = perEuro.get(currency);
    if (r == null) throw new IllegalArgumentException("no rate for " + currency);
    return r;
  }
}
