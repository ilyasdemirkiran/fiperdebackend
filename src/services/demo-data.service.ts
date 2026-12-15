import {Timestamp} from "firebase-admin/firestore";
import {AppError} from "@/middleware/error-handler";
import {runExclusive} from "@/middleware/serialize-writes";
import {CompanyRepository} from "@/repositories/company.repository";
import {DemoDataRepository} from "@/repositories/demo-data.repository";
import type {Company} from "@/types/company/company";
import {type DemoDataSummary, EMPTY_DEMO_DATA} from "@/types/company/demo_data";
import {type FIUser, isAdmin} from "@/types/user/fi_user";
import {logger} from "@/utils/logger";

/** Yeni firmaya kayıtta kopyalanan örnek (demo) kayıtların özeti ve tek seferlik silinmesi */
export class DemoDataService {
  constructor(
    private readonly companyRepo: Pick<CompanyRepository, "findById" | "update" | "bumpCatalogVersion"> = new CompanyRepository(),
    private readonly demoDataRepo: Pick<DemoDataRepository, "summarize" | "deleteAll"> = new DemoDataRepository(),
  ) {}

  async getSummary(user: FIUser): Promise<DemoDataSummary> {
    const {companyId, company} = await this.requireCompany(user);
    return this.hasNothingToDelete(company) ? EMPTY_DEMO_DATA : this.demoDataRepo.summarize(companyId);
  }

  /** Silinen kayıt sayılarını döner. İkinci çağrı hiçbir şey silmez. */
  async deleteDemoData(user: FIUser): Promise<DemoDataSummary> {
    const {companyId} = await this.requireCompany(user);

    return runExclusive(`demo-data:${companyId}`, async () => {
      const {company} = await this.requireCompany(user);
      if (this.hasNothingToDelete(company)) return EMPTY_DEMO_DATA;

      const summary = await this.demoDataRepo.summarize(companyId);
      await this.demoDataRepo.deleteAll(companyId);
      await this.companyRepo.update(companyId, {demoDataDeletedAt: Timestamp.now()});
      await this.companyRepo.bumpCatalogVersion(companyId);
      logger.info("Demo data deleted", {companyId, userId: user._id, ...summary});
      return summary;
    });
  }

  /**
   * Demo firmanın kendi kayıtları yeni firmaların kaynağıdır, silinmez. Silme bir kez yapılır: sonrasında kalan
   * örnek müşteri/tedarikçi firmanın kullandığı kayıttır, bağı kopsa bile örnek sayılmaz.
   */
  private hasNothingToDelete(company: Company): boolean {
    return company.isDemo || !!company.demoDataDeletedAt;
  }

  private async requireCompany(user: FIUser): Promise<{ companyId: string; company: Company }> {
    if (!user.companyId) {
      throw new AppError(403, "User does not belong to a company", "COMPANY_REQUIRED");
    }
    if (!isAdmin(user.role)) {
      throw new AppError(403, "Only admins can manage demo data", "FORBIDDEN");
    }
    const company = await this.companyRepo.findById(user.companyId);
    if (!company) {
      throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    }
    return {companyId: user.companyId, company};
  }
}
