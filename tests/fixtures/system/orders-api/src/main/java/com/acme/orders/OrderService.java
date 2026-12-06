package com.acme.orders;

import com.acme.shared.Money;

public class OrderService {
  public Order find(long id) {
    return new Order(id);
  }

  public Order find(String name) {
    return new Order(1L);
  }

  public Money price(long id) {
    return Money.of(id);
  }
}
