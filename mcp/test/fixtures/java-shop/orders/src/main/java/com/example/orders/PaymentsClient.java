package com.example.orders;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestTemplate;

@Component
public class PaymentsClient {
  private final RestTemplate restTemplate = new RestTemplate();

  @Value("${payments.url}")
  private String paymentsUrl;

  public void charge(Order order) {
    restTemplate.postForObject(paymentsUrl + "/charge", order, String.class);
  }
}
