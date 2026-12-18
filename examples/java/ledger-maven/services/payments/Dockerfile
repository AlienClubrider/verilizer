# CI builds the jars first (mvn package dependency:copy-dependencies); this only packages them.
FROM eclipse-temurin:17-jre
COPY target/payments-*.jar /app/payments.jar
COPY target/dependency/ /app/lib/
EXPOSE 8080
CMD ["java", "-cp", "/app/payments.jar:/app/lib/*", "com.example.ledger.payments.PaymentsServer"]
