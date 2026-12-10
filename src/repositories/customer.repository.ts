import {ClientSession, Collection, ObjectId} from "mongodb";
import type {CustomerDb, CustomerStatus} from "@/types/customer/customer";
import {logger} from "@/utils/logger";
import {
  getCustomerImagesCollection,
  getCustomersCollection,
  getSalesCollection,
} from "@/repositories/collections/customer.collections";

export class CustomerRepository {
  private getCollection(companyId: string): Collection<CustomerDb> {
    return getCustomersCollection(companyId);
  }

  async create(companyId: string, customer: CustomerDb): Promise<Omit<CustomerDb, "_id">> {
    try {
      const collection = this.getCollection(companyId);
      await collection.insertOne(customer as any);
      logger.info("Customer created", {customerId: customer._id, companyId});
      return customer;
    } catch (error) {
      logger.error("Failed to create customer", error);
      throw error;
    }
  }

  async findById(companyId: string, id: string): Promise<CustomerDb | null> {
    try {
      const collection = this.getCollection(companyId);
      return await collection.findOne({_id: new ObjectId(id)} as any);
    } catch (error) {
      logger.error("Failed to find customer by ID", error);
      throw error;
    }
  }

  /**
   * Tüm müşteriler + liste özetleri (para birimi bazında açık borç, fotoğraf sayısı), en yeni önce.
   * Özetler satış ve fotoğraf koleksiyonlarında müşteriye göre bir kez gruplanıp birleştirilir:
   * müşteri başına $lookup 10.000 müşteride ~650 ms sürüyordu, bu yol ~80 ms.
   */
  async getAll(companyId: string, status?: CustomerStatus): Promise<CustomerDb[]> {
    try {
      const query: any = {};
      if (status) {
        query.status = status;
      }

      const [customers, debtRows, imageRows] = await Promise.all([
        this.getCollection(companyId).find(query).sort({_id: -1}).toArray(),
        getSalesCollection(companyId)
          .aggregate<{ _id: { customerId: string; currency: string }; totalDebt: number }>([
            {$match: {status: {$ne: "deleted"}}},
            {
              $group: {
                _id: {customerId: "$customerId", currency: "$currency"},
                totalDebt: {$sum: {$subtract: ["$totalAmount", "$totalPaidAmount"]}},
              },
            },
            {$match: {totalDebt: {$gt: 0}}},
          ])
          .toArray(),
        getCustomerImagesCollection(companyId)
          .aggregate<{ _id: string; count: number }>([{$group: {_id: "$customerId", count: {$sum: 1}}}])
          .toArray(),
      ]);

      const debts = new Map<string, { currency: string; totalDebt: number }[]>();
      for (const row of debtRows) {
        const list = debts.get(row._id.customerId) ?? [];
        list.push({currency: row._id.currency, totalDebt: row.totalDebt});
        debts.set(row._id.customerId, list);
      }
      const imageCounts = new Map(imageRows.map((row) => [row._id, row.count]));

      return customers.map((customer) => {
        const id = String(customer._id);
        const {sales: _sales, ...rest} = customer as CustomerDb & { sales?: unknown };
        return {...rest, imageCount: imageCounts.get(id) ?? 0, debt: debts.get(id) ?? []} as CustomerDb;
      });
    } catch (error) {
      logger.error("Failed to fetch all customers", error);
      throw error;
    }
  }

  async findAll(
    companyId: string,
    options: {
      page: number;
      limit: number;
      status?: string;
      search?: string;
    }
  ): Promise<{ customers: CustomerDb[]; total: number }> {
    try {
      const collection = this.getCollection(companyId);
      const {page, limit, status, search} = options;
      const skip = (page - 1) * limit;

      // Build query
      const query: any = {};

      if (status) {
        query.status = status;
      }

      if (search) {
        query.$or = [
          {name: {$regex: search, $options: "i"}},
          {surname: {$regex: search, $options: "i"}},
        ];
      }

      // Execute queries in parallel
      const [customers, total] = await Promise.all([
        collection
          .find(query)
          .sort({createdAt: -1})
          .skip(skip)
          .limit(limit)
          .toArray(),
        collection.countDocuments(query),
      ]);

      logger.debug("Customers fetched", {companyId, count: customers.length, total});

      return {customers, total};
    } catch (error) {
      logger.error("Failed to fetch customers", error);
      throw error;
    }
  }

  async update(
    companyId: string,
    id: string,
    updates: Partial<CustomerDb>
  ): Promise<CustomerDb | null> {
    try {
      const collection = this.getCollection(companyId);
      const result = await collection.findOneAndUpdate(
        {_id: new ObjectId(id)} as any,
        {$set: {...updates, updatedAt: new Date()}},
        {returnDocument: "after"}
      );

      if (result) {
        logger.info("Customer updated", {customerId: id, companyId});
      }

      return result;
    } catch (error) {
      logger.error("Failed to update customer", error);
      throw error;
    }
  }

  async delete(companyId: string, id: string, session?: ClientSession): Promise<boolean> {
    try {
      const collection = this.getCollection(companyId);
      const result = await collection.deleteOne({_id: new ObjectId(id)} as any, {session});
      const deleted = result.deletedCount > 0;

      if (deleted) {
        logger.info("Customer deleted", {customerId: id, companyId});
      }

      return deleted;
    } catch (error) {
      logger.error("Failed to delete customer", error);
      throw error;
    }
  }

  async exists(companyId: string, id: string): Promise<boolean> {
    try {
      const collection = this.getCollection(companyId);
      const count = await collection.countDocuments({_id: new ObjectId(id)} as any);
      return count > 0;
    } catch (error) {
      logger.error("Failed to check customer existence", error);
      throw error;
    }
  }
}
