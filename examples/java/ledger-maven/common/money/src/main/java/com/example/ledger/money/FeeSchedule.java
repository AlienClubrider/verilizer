package com.example.ledger.money;

/** What a payment costs: a percentage of the amount plus a fixed part. */
public class FeeSchedule {
  private final int basisPoints;
  private final long fixedCents;

  public FeeSchedule(int basisPoints, long fixedCents) {
    this.basisPoints = basisPoints;
    this.fixedCents = fixedCents;
  }

  public Money feeFor(Money amount) {
    long percent = Math.round(amount.cents() * basisPoints / 10_000.0);
    return new Money(percent + fixedCents, amount.currency());
  }
}
