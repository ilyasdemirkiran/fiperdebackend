/** Kayıtta demo firmadan kopyalanan ve silinebilecek örnek kayıt sayıları */
export type DemoDataSummary = {
  customers: number;
  quotes: number;
  sales: number;
  products: number;
  vendors: number;
  photos: number;
  tasks: number;
};

export const EMPTY_DEMO_DATA: DemoDataSummary = {
  customers: 0, quotes: 0, sales: 0, products: 0, vendors: 0, photos: 0, tasks: 0,
};
