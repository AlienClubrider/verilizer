package com.example.orders;

import io.awspring.cloud.sqs.operations.SqsTemplate;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class OrderEventsPublisher {
  private final SqsTemplate sqsTemplate;

  @Value("${app.queues.orderEvents}")
  private String queueUrl;

  public OrderEventsPublisher(SqsTemplate sqsTemplate) {
    this.sqsTemplate = sqsTemplate;
  }

  public void orderPlaced(Order order) {
    sqsTemplate.send(queueUrl, order);
  }
}
