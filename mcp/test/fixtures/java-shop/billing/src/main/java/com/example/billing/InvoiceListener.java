package com.example.billing;

import io.awspring.cloud.sqs.annotation.SqsListener;
import org.springframework.stereotype.Component;

@Component
public class InvoiceListener {
  private final InvoiceStore store;

  public InvoiceListener(InvoiceStore store) {
    this.store = store;
  }

  @SqsListener("${ORDER_EVENTS_QUEUE:order-events}")
  public void onOrderEvent(String body) {
    store.save(body);
  }
}
