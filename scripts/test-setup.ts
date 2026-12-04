// `bun test` öncesi yüklenir: env.ts zorunlu değişkenleri doğrular, testlerde sabit bir JWT anahtarı yeter.
process.env.JWT_SECRET ??= "test-jwt-secret-0123456789abcdef0123456789abcdef";
