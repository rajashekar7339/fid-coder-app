package com.acme.shared;

public class Money {
  private final long cents;

  private Money(long cents) {
    this.cents = cents;
  }

  public static Money of(long cents) {
    return new Money(cents);
  }
}
