package com.example.ledger.payments;

import static org.junit.jupiter.api.Assertions.assertEquals;

import com.example.ledger.money.FeeSchedule;
import org.junit.jupiter.api.Test;

class QuoteServiceTest {
  @Test
  void addsPercentAndFixedFee() {
    QuoteService.Quote q = new QuoteService(new FeeSchedule(150, 25)).quote(10_000, "EUR");
    assertEquals(175, q.fee().cents());
    assertEquals(10_175, q.total().cents());
  }
}
