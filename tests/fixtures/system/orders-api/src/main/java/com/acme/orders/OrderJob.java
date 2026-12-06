package com.acme.orders;

public class OrderJob {
  private final OrderService orders;

  public OrderJob(OrderService orders) {
    this.orders = orders;
  }

  public void run() {
    orders.find(1L);
  }
}
