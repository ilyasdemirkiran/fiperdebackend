import { z } from "zod";

/** KDV oranı (%): ürün, tedarikçi ve teklif satırı aynı sınırı kullanır */
export const vatRateSchema = z
  .number()
  .min(0, "KDV oranı 0 veya daha büyük olmalıdır")
  .max(100, "KDV oranı en fazla 100 olabilir");
