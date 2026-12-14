import {CompanyNoteRepository} from "@/repositories/company-note.repository";
import {StatisticsRepository} from "@/repositories/statistics.repository";
import {computeStatistics, turkeyDay} from "@/services/management-statistics";
import {AppError} from "@/middleware/error-handler";
import type {
  ManagementStatistics,
  StatisticsCompanyInput,
  StatisticsPeriod,
} from "@/types/management/statistics";

/** Firma başına birkaç sorgu; Mongo'yu boğmamak için gruplar halinde */
const BATCH = 10;

export class StatisticsService {
  constructor(
    private repository: StatisticsRepository = new StatisticsRepository(),
    private noteRepository: CompanyNoteRepository = new CompanyNoteRepository(),
  ) {}

  async getStatistics(days: StatisticsPeriod, now: Date = new Date()): Promise<ManagementStatistics> {
    const [companies, users, subscriptionEnds, notes] = await Promise.all([
      this.repository.findCompanies(),
      this.repository.findUserFacts(),
      this.repository.findSubscriptionEnds(),
      this.noteRepository.countByCompany(),
    ]);

    const excluded: ManagementStatistics["excluded"] = [];
    const included: typeof companies = [];
    for (const company of companies) {
      const companyId = company._id.toString();
      const reason = company.isDemo
        ? "demo"
        : company.excludedFromStatistics
          ? "manual"
          : !users.has(companyId)
            ? "no_users"
            : null;
      if (reason) excluded.push({companyId, name: company.name, reason});
      else included.push(company);
    }

    const inputs: StatisticsCompanyInput[] = [];
    for (let i = 0; i < included.length; i += BATCH) {
      const batch = await Promise.all(
        included.slice(i, i + BATCH).map(async (company) => {
          const companyId = company._id.toString();
          const end = subscriptionEnds.get(companyId);
          return {
            ...(await this.repository.findUsage(companyId)),
            companyId,
            name: company.name,
            // Firma `_id`'si kayıt anında üretilir
            createdDay: turkeyDay(company._id.getTimestamp()),
            hasPassword: users.get(companyId)!.hasPassword,
            notesCount: notes.get(companyId) ?? 0,
            subscriptionEndDay: end ? turkeyDay(end) : null,
          };
        }),
      );
      inputs.push(...batch);
    }

    return {...computeStatistics(inputs, days, now), excluded};
  }

  async setExcluded(companyId: string, excluded: boolean): Promise<void> {
    if (!(await this.repository.setExcluded(companyId, excluded))) {
      throw new AppError(404, "Company not found", "COMPANY_NOT_FOUND");
    }
  }
}
