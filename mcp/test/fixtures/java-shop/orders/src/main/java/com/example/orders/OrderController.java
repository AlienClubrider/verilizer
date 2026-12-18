package com.example.orders;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/orders")
public class OrderController {
  private final OrderRepository repo;
  private final OrderEventsPublisher events;
  private final PaymentsClient payments;

  public OrderController(OrderRepository repo, OrderEventsPublisher events, PaymentsClient payments) {
    this.repo = repo;
    this.events = events;
    this.payments = payments;
  }

  @PostMapping
  public Order create(@RequestBody Order order) {
    payments.charge(order);
    Order saved = repo.save(order);
    events.orderPlaced(saved);
    return saved;
  }

  @GetMapping("/{id}")
  public Order get(@PathVariable long id) {
    return repo.findById(id).orElseThrow();
  }

  @RequestMapping(value = "/{id}/cancel", method = RequestMethod.PUT)
  public Order cancel(@PathVariable long id) {
    return repo.findById(id).orElseThrow();
  }
}
