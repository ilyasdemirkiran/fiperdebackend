import {CustomerRepository} from "@/repositories/customer.repository";
import {CustomerImageRepository} from "@/repositories/customer-image.repository";
import {SaleRepository} from "@/repositories/sale.repository";
import {CustomerNoteRepository} from "@/repositories/customer-note.repository";
import {QuoteRepository} from "@/repositories/quote.repository";
import {getClient} from "@/config/database";
import {type CreateCustomerInput, createCustomerSchema, type CustomerDb, type UpdateCustomerInput, updateCustomerSchema,} from "@/types/customer/customer";
import {AppError} from "@/middleware/error-handler";
import {logger} from "@/utils/logger";
import type {UserRole} from "@/types/user/fi_user";
import {Timestamp} from "firebase-admin/firestore";

import {DayScheduleRepository, type CustomerTaskItem} from "@/repositories/day-schedule.repository";

export class CustomerService {
  private repository: CustomerRepository;
  private scheduleRepository: DayScheduleRepository;

  constructor(
    repository?: CustomerRepository,
    scheduleRepository?: DayScheduleRepository
  ) {
    this.repository = repository ?? new CustomerRepository();
    this.scheduleRepository = scheduleRepository ?? new DayScheduleRepository();
  }

  async createCustomer(
    companyId: string,
    input: CreateCustomerInput
  ): Promise<CustomerDb> {
    // Validate input
    const validatedInput = createCustomerSchema.parse(input);
    // Omit _id - MongoDB will auto-generate ObjectId
    const customer: Omit<CustomerDb, "_id"> = {
      name: validatedInput.name,
      surname: validatedInput.surname,
      status: validatedInput.status ?? "active",
      phone: validatedInput.phone ?? "",
      city: validatedInput.city ?? "",
      district: validatedInput.district ?? "",
      address: validatedInput.address ?? "",
      imageCount: 0,
      createdAt: Timestamp.now(),
    };

    return await this.repository.create(companyId, customer);
  }

  async getCustomer(companyId: string, id: string): Promise<CustomerDb> {
    const customer = await this.repository.findById(companyId, id);

    if (!customer) {
      throw new AppError(404, "Customer not found", "CUSTOMER_NOT_FOUND");
    }

    return customer;
  }

  async listCustomers(
    companyId: string,
    options: {
      page: number;
      limit: number;
      status?: string;
      search?: string;
    }
  ): Promise<{ customers: CustomerDb[]; total: number }> {
    return await this.repository.findAll(companyId, options);
  }

  async getAllActiveCustomers(companyId: string): Promise<CustomerDb[]> {
    return await this.repository.getAll(companyId, "active");
  }

  async getAllCustomers(companyId: string): Promise<CustomerDb[]> {
    return await this.repository.getAll(companyId);
  }

  async updateCustomer(
    companyId: string,
    id: string,
    input: UpdateCustomerInput
  ): Promise<CustomerDb> {
    // Validate input
    const validatedInput = updateCustomerSchema.parse(input);

    // Check if customer exists
    const exists = await this.repository.exists(companyId, id);
    if (!exists) {
      throw new AppError(404, "Customer not found", "CUSTOMER_NOT_FOUND");
    }

    const updated = await this.repository.update(companyId, id, validatedInput);

    if (!updated) {
      throw new AppError(500, "Failed to update customer", "UPDATE_FAILED");
    }

    return updated;
  }

  async deleteCustomer(
    companyId: string,
    id: string,
    userRole: UserRole
  ): Promise<void> {
    // Check if customer exists
    const exists = await this.repository.exists(companyId, id);
    if (!exists) {
      throw new AppError(404, "Customer not found", "CUSTOMER_NOT_FOUND");
    }

    if (userRole === "user") {
      // Soft delete: set status to inactive
      const updated = await this.repository.update(companyId, id, {
        status: "inactive",
      });

      if (!updated) {
        throw new AppError(500, "Failed to deactivate customer", "UPDATE_FAILED");
      }

      logger.info("Customer deactivated (soft delete)", {id, companyId, userRole});
    } else {
      // Hard delete: permanently remove from database with transaction
      const client = getClient();
      const session = client.startSession();

      try {
        await session.withTransaction(async () => {
          // Delete customer
          const deleted = await this.repository.delete(companyId, id, session);

          if (!deleted) {
            throw new AppError(500, "Failed to delete customer", "DELETE_FAILED");
          }

          // Delete associated images
          const imageRepo = new CustomerImageRepository();
          const deletedImagesCount = await imageRepo.deleteAllByCustomerId(companyId, id, session);

          // Delete associated sales and logs
          const saleRepo = new SaleRepository();
          const deletedSalesCount = await saleRepo.deleteByCustomerId(companyId, id, session);

          // Delete associated notes
          const noteRepo = new CustomerNoteRepository();
          const deletedNotesCount = await noteRepo.deleteAllByCustomerId(companyId, id, session);

          // Teklifler silinmez, müşteri bağlantısı kaldırılır (müşteri adı teklifte kalır)
          const unlinkedQuotesCount = await new QuoteRepository().unlinkCustomer(companyId, id, session);
          // Randevu görevleri de silinmez; müşteri bağlantısı kaldırılır
          const unlinkedDaysCount = await this.scheduleRepository.unlinkCustomer(companyId, id, session);

          logger.info(`Deleted ${deletedImagesCount} images, ${deletedSalesCount} sales, ${deletedNotesCount} notes unlinked ${unlinkedQuotesCount} quotes and ${unlinkedDaysCount} schedule days for customer ${id}`, {companyId});
        });

        logger.info("Customer and associated images permanently deleted (hard delete)", {id, companyId, userRole});
      } catch (error) {
        logger.error("Failed to delete customer with transaction", error);
        throw error;
      } finally {
        await session.endSession();
      }
    }
  }

  async getCustomerTasks(companyId: string, customerId: string): Promise<CustomerTaskItem[]> {
    const exists = await this.repository.exists(companyId, customerId);
    if (!exists) {
      throw new AppError(404, "Customer not found", "CUSTOMER_NOT_FOUND");
    }

    return await this.scheduleRepository.getTasksByCustomerId(companyId, customerId);
  }
}

