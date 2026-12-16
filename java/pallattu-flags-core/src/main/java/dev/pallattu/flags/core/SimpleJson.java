package dev.pallattu.flags.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Pure-JDK RFC 8259 JSON parser and compact serializer with zero third-party dependencies.
 */
public final class SimpleJson {

  private final String input;
  private int pos;

  private SimpleJson(String input) {
    this.input = input;
    this.pos = 0;
  }

  public static Object parse(String json) {
    if (json == null) {
      throw new IllegalArgumentException("JSON input must not be null.");
    }
    SimpleJson parser = new SimpleJson(json);
    parser.skipWhitespace();
    Object value = parser.readValue();
    parser.skipWhitespace();
    if (parser.pos < parser.input.length()) {
      throw new IllegalArgumentException("Unexpected trailing JSON content at index " + parser.pos);
    }
    return value;
  }

  @SuppressWarnings("unchecked")
  public static Map<String, Object> parseObject(String json) {
    Object parsed = parse(json);
    if (!(parsed instanceof Map<?, ?> map)) {
      throw new IllegalArgumentException("Expected a JSON object.");
    }
    return (Map<String, Object>) map;
  }

  public static String stringify(Object value) {
    StringBuilder sb = new StringBuilder();
    writeJson(value, sb);
    return sb.toString();
  }

  private Object readValue() {
    skipWhitespace();
    if (pos >= input.length()) {
      throw new IllegalArgumentException("Unexpected end of JSON input.");
    }
    char ch = input.charAt(pos);
    return switch (ch) {
      case '{' -> readObject();
      case '[' -> readArray();
      case '"' -> readString();
      case 't' -> readLiteral("true", Boolean.TRUE);
      case 'f' -> readLiteral("false", Boolean.FALSE);
      case 'n' -> readLiteral("null", null);
      default -> {
        if (ch == '-' || (ch >= '0' && ch <= '9')) {
          yield readNumber();
        }
        throw new IllegalArgumentException("Unexpected character '" + ch + "' at index " + pos);
      }
    };
  }

  private Map<String, Object> readObject() {
    expect('{');
    Map<String, Object> map = new LinkedHashMap<>();
    skipWhitespace();
    if (peek('}')) {
      pos++;
      return map;
    }
    while (true) {
      skipWhitespace();
      if (!peek('"')) {
        throw new IllegalArgumentException("Expected string key at index " + pos);
      }
      String key = readString();
      skipWhitespace();
      expect(':');
      Object val = readValue();
      map.put(key, val);
      skipWhitespace();
      if (peek(',')) {
        pos++;
      } else if (peek('}')) {
        pos++;
        return map;
      } else {
        throw new IllegalArgumentException("Expected ',' or '}' at index " + pos);
      }
    }
  }

  private List<Object> readArray() {
    expect('[');
    List<Object> list = new ArrayList<>();
    skipWhitespace();
    if (peek(']')) {
      pos++;
      return list;
    }
    while (true) {
      list.add(readValue());
      skipWhitespace();
      if (peek(',')) {
        pos++;
      } else if (peek(']')) {
        pos++;
        return list;
      } else {
        throw new IllegalArgumentException("Expected ',' or ']' at index " + pos);
      }
    }
  }

  private String readString() {
    expect('"');
    StringBuilder sb = new StringBuilder();
    while (pos < input.length()) {
      char ch = input.charAt(pos++);
      if (ch == '"') {
        return sb.toString();
      }
      if (ch == '\\') {
        if (pos >= input.length()) {
          throw new IllegalArgumentException("Unterminated escape sequence.");
        }
        char esc = input.charAt(pos++);
        switch (esc) {
          case '"', '\\', '/' -> sb.append(esc);
          case 'b' -> sb.append('\b');
          case 'f' -> sb.append('\f');
          case 'n' -> sb.append('\n');
          case 'r' -> sb.append('\r');
          case 't' -> sb.append('\t');
          case 'u' -> {
            if (pos + 4 > input.length()) {
              throw new IllegalArgumentException("Invalid unicode escape at index " + pos);
            }
            String hex = input.substring(pos, pos + 4);
            pos += 4;
            sb.append((char) Integer.parseInt(hex, 16));
          }
          default -> throw new IllegalArgumentException("Invalid escape '\\" + esc + "' at index " + pos);
        }
      } else {
        sb.append(ch);
      }
    }
    throw new IllegalArgumentException("Unterminated JSON string.");
  }

  private Number readNumber() {
    int start = pos;
    if (peek('-')) {
      pos++;
    }
    boolean isFloat = false;
    while (pos < input.length()) {
      char ch = input.charAt(pos);
      if (ch >= '0' && ch <= '9') {
        pos++;
      } else if (ch == '.' || ch == 'e' || ch == 'E' || ch == '+' || ch == '-') {
        if (ch == '-' && pos == start) {
          break;
        }
        if ((ch == '+' || ch == '-') && pos > start) {
          char prev = input.charAt(pos - 1);
          if (prev != 'e' && prev != 'E') {
            break;
          }
        }
        isFloat = true;
        pos++;
      } else {
        break;
      }
    }
    String raw = input.substring(start, pos);
    try {
      if (!isFloat) {
        return Long.parseLong(raw);
      }
      return Double.parseDouble(raw);
    } catch (NumberFormatException ex) {
      throw new IllegalArgumentException("Invalid number '" + raw + "' at index " + start, ex);
    }
  }

  private Object readLiteral(String literal, Object value) {
    if (input.startsWith(literal, pos)) {
      pos += literal.length();
      return value;
    }
    throw new IllegalArgumentException("Expected '" + literal + "' at index " + pos);
  }

  private void skipWhitespace() {
    while (pos < input.length()) {
      char ch = input.charAt(pos);
      if (ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r') {
        pos++;
      } else {
        break;
      }
    }
  }

  private boolean peek(char expected) {
    return pos < input.length() && input.charAt(pos) == expected;
  }

  private void expect(char expected) {
    if (pos >= input.length() || input.charAt(pos) != expected) {
      throw new IllegalArgumentException("Expected '" + expected + "' at index " + pos);
    }
    pos++;
  }

  private static void writeJson(Object value, StringBuilder sb) {
    if (value == null) {
      sb.append("null");
    } else if (value instanceof Boolean || value instanceof Number) {
      sb.append(value);
    } else if (value instanceof String s) {
      writeString(s, sb);
    } else if (value instanceof Map<?, ?> map) {
      sb.append('{');
      boolean first = true;
      for (Map.Entry<?, ?> entry : map.entrySet()) {
        if (!first) {
          sb.append(',');
        }
        first = false;
        writeString(String.valueOf(entry.getKey()), sb);
        sb.append(':');
        writeJson(entry.getValue(), sb);
      }
      sb.append('}');
    } else if (value instanceof Iterable<?> list) {
      sb.append('[');
      boolean first = true;
      for (Object item : list) {
        if (!first) {
          sb.append(',');
        }
        first = false;
        writeJson(item, sb);
      }
      sb.append(']');
    } else {
      writeString(String.valueOf(value), sb);
    }
  }

  private static void writeString(String s, StringBuilder sb) {
    sb.append('"');
    for (int i = 0; i < s.length(); i++) {
      char ch = s.charAt(i);
      switch (ch) {
        case '"' -> sb.append("\\\"");
        case '\\' -> sb.append("\\\\");
        case '\b' -> sb.append("\\b");
        case '\f' -> sb.append("\\f");
        case '\n' -> sb.append("\\n");
        case '\r' -> sb.append("\\r");
        case '\t' -> sb.append("\\t");
        default -> {
          if (ch < 0x20) {
            sb.append(String.format("\\u%04x", (int) ch));
          } else {
            sb.append(ch);
          }
        }
      }
    }
    sb.append('"');
  }
}
