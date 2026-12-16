# Spring Boot Example (`pallattu-flags-spring-boot-starter`)

Demonstrates local `flags.json` loading, OpenFeature `Client` injection, `@FeatureGate` AOP guards, and Actuator `/actuator/health`.

## Run

First install the Pallattu Flags Java modules to your local Maven cache:

```sh
cd ../../java && ./mvnw -B install -DskipTests
cd ../examples/spring-boot-app && mvn spring-boot:run
```

Then test:

```sh
curl "http://localhost:8090/checkout?userId=u1&plan=pro"
curl "http://localhost:8090/actuator/health"
```
