package com.example.orders;

import jakarta.persistence.*;

@Entity
@Table(name = "orders")
public class Order {
  @Id @GeneratedValue(strategy = GenerationType.IDENTITY) public Long id;
  public String sku;
  public int qty;
  public String status = "NEW";
}
