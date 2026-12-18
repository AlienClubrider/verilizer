package com.example.ledger.payments;

import com.example.ledger.money.FeeSchedule;
import com.example.ledger.money.Money;

/** Quotes what a payer is charged: the amount plus the fee. */
public class QuoteService {
  private final FeeSchedule fees;

  public QuoteService(FeeSchedule fees) {
    this.fees = fees;
  }

  public Quote quote(long amountCents, String currency) {
    Money amount = new Money(amountCents, currency);
    Money fee = fees.feeFor(amount);
    return new Quote(amount, fee, amount.plus(fee));
  }

  public record Quote(Money amount, Money fee, Money total) {
    public String toJson() {
      return String.format("{\"amount\":%d,\"fee\":%d,\"total\":%d,\"currency\":\"%s\"}",
          amount.cents(), fee.cents(), total.cents(), total.currency());
    }
  }
}
