package com.example.rates;

/** A conversion someone asks for: now (spot) or at a later date (forward). */
public sealed interface Conversion {
  record Spot(String from, String to, long cents) implements Conversion {}

  record Forward(String from, String to, long cents, int days) implements Conversion {}
}
