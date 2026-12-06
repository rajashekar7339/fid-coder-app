package com.acme.orders;

public class Order {
  private final long id;

  public Order(long id) {
    this.id = id;
  }

  public long id() {
    return this.id;
  }
}
