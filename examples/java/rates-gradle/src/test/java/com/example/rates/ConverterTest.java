package com.example.rates;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.Map;
import org.junit.jupiter.api.Test;

class ConverterTest {
  @Test
  void spotUsesTheSpread() {
    Converter c = new Converter(Map.of("EUR", 1.0, "USD", 1.10), 0.01);
    assertEquals(10_890, c.convert(new Conversion.Spot("EUR", "USD", 10_000)));
  }
}
