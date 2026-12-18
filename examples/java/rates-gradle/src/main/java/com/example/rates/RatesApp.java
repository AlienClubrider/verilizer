package com.example.rates;

import java.util.Map;

/** Prints a conversion: RatesApp EUR USD 10000 [days]. */
public final class RatesApp {
  private RatesApp() {}

  public static void main(String[] args) {
    Converter converter = new Converter(Map.of("EUR", 1.0, "USD", 1.08, "GBP", 0.85), 0.005);
    String from = args.length > 0 ? args[0] : "EUR";
    String to = args.length > 1 ? args[1] : "USD";
    long cents = args.length > 2 ? Long.parseLong(args[2]) : 10_000;
    Conversion c = args.length > 3 ? new Conversion.Forward(from, to, cents, Integer.parseInt(args[3])) : new Conversion.Spot(from, to, cents);
    System.out.println(converter.convert(c));
  }
}
