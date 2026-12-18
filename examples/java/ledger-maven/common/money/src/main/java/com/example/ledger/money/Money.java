package com.example.ledger.money;

/** An amount in minor units (cents) of one currency. */
public record Money(long cents, String currency) {
  public Money {
    if (cents < 0) throw new IllegalArgumentException("amount must not be negative");
    if (currency == null || currency.length() != 3) throw new IllegalArgumentException("currency must be a 3-letter code");
  }

  public Money plus(Money other) {
    if (!currency.equals(other.currency)) throw new IllegalArgumentException("cannot add " + other.currency + " to " + currency);
    return new Money(cents + other.cents, currency);
  }

  @Override
  public String toString() {
    return String.format("%d.%02d %s", cents / 100, cents % 100, currency);
  }
}
