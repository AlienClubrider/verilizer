package com.example.billing;

import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class BillingController {
  @GetMapping("/health")
  public String health() {
    return "ok";
  }

  @Scheduled(cron = "0 0 * * * *")
  public void closeDailyInvoices() {
    // roll up the day's invoices
  }
}
