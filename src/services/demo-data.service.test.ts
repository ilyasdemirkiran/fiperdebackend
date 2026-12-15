import {beforeEach, describe, expect, it, mock, spyOn} from "bun:test";
import {DemoDataService} from "./demo-data.service";
import {EMPTY_DEMO_DATA} from "@/types/company/demo_data";
import {logger} from "@/utils/logger";

const companyId = "6b17b3b1c3a20247e6777a62";
const user = (over: object = {}) => ({_id: "u1", companyId, role: "admin", ...over}) as any;
const summary = {...EMPTY_DEMO_DATA, customers: 4, quotes: 4};

describe("DemoDataService", () => {
  let company: any;
  let companyRepo: any;
  let demoRepo: any;
  let service: DemoDataService;

  beforeEach(() => {
    spyOn(logger, "info").mockImplementation(() => {});
    company = {name: "Firma", isDemo: false};
    companyRepo = {
      findById: mock(async () => company),
      update: mock(async (_id: string, set: object) => (company = {...company, ...set})),
      bumpCatalogVersion: mock(async () => {}),
    };
    demoRepo = {summarize: mock(async () => summary), deleteAll: mock(async () => {})};
    service = new DemoDataService(companyRepo, demoRepo);
  });

  it("deletes once, even when two requests arrive together", async () => {
    const results = await Promise.all([service.deleteDemoData(user()), service.deleteDemoData(user())]);
    expect(results).toEqual([summary, EMPTY_DEMO_DATA]);
    expect(demoRepo.deleteAll).toHaveBeenCalledTimes(1);
    expect(companyRepo.bumpCatalogVersion).toHaveBeenCalledTimes(1);
    expect(await service.getSummary(user())).toEqual(EMPTY_DEMO_DATA);
  });

  it("can be retried when the deletion fails", async () => {
    demoRepo.deleteAll.mockRejectedValueOnce(new Error("db"));
    await expect(service.deleteDemoData(user())).rejects.toThrow("db");
    expect(company.demoDataDeletedAt).toBeUndefined();
    expect(await service.deleteDemoData(user())).toEqual(summary);
  });

  it("never touches the demo company itself", async () => {
    company.isDemo = true;
    expect(await service.getSummary(user())).toEqual(EMPTY_DEMO_DATA);
    await service.deleteDemoData(user());
    expect(demoRepo.deleteAll).not.toHaveBeenCalled();
  });

  it("refuses members and users without a company", async () => {
    await expect(service.deleteDemoData(user({role: "user"}))).rejects.toMatchObject({statusCode: 403});
    await expect(service.getSummary(user({role: "user"}))).rejects.toMatchObject({statusCode: 403});
    await expect(service.deleteDemoData(user({companyId: undefined}))).rejects.toMatchObject({statusCode: 403});
    expect(demoRepo.deleteAll).not.toHaveBeenCalled();
  });
});
