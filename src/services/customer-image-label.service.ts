import {CustomerImageLabelRepository} from "@/repositories/customer-image-label.repository";
import type {CustomerImageLabel} from "@/types/customer/image/customer_image_label";
import {AppError} from "@/middleware/error-handler";
import {logger} from "@/utils/logger";

/** Etiket adı karşılaştırması: baştaki/sondaki boşluk, çoklu boşluk ve Türkçe büyük/küçük harf farkı yok sayılır */
const labelKey = (name: string) => name.trim().replace(/\s+/g, " ").toLocaleLowerCase("tr");

export class CustomerImageLabelService {
  private repository: CustomerImageLabelRepository;

  constructor(repository?: CustomerImageLabelRepository) {
    this.repository = repository ?? new CustomerImageLabelRepository();
  }

  /**
   * Aynı adlı ikinci etiket showroom'da iki ayrı koleksiyon gibi görünür ve fotoğraflar ikisine
   * dağılır; ad şirket içinde tekil tutulur.
   */
  private async assertUniqueName(companyId: string, name: string, exceptId?: string): Promise<string> {
    const cleaned = name.trim().replace(/\s+/g, " ");
    if (!cleaned) {
      throw new AppError(400, "Label name is required", "VALIDATION_ERROR");
    }
    const labels = (await this.repository.findAll(companyId)) ?? [];
    const key = labelKey(cleaned);
    const duplicate = labels.some((l) => labelKey(l.name) === key && l._id?.toString() !== exceptId);
    if (duplicate) {
      throw new AppError(409, "A label with this name already exists", "LABEL_EXISTS");
    }
    return cleaned;
  }

  async createLabel(companyId: string, name: string): Promise<CustomerImageLabel> {
    const cleaned = await this.assertUniqueName(companyId, name);
    // Omit _id - MongoDB will auto-generate ObjectId
    const label: Omit<CustomerImageLabel, "_id"> = {
      name: cleaned,
    };

    return await this.repository.create(companyId, label);
  }

  async getLabel(companyId: string, id: string): Promise<CustomerImageLabel> {
    const label = await this.repository.findById(companyId, id);

    if (!label) {
      throw new AppError(404, "Label not found", "LABEL_NOT_FOUND");
    }

    return label;
  }

  async listLabels(companyId: string): Promise<CustomerImageLabel[]> {
    return await this.repository.findAll(companyId);
  }

  async updateLabel(
    companyId: string,
    id: string,
    name: string
  ): Promise<CustomerImageLabel> {
    const exists = await this.repository.exists(companyId, id);
    if (!exists) {
      throw new AppError(404, "Label not found", "LABEL_NOT_FOUND");
    }

    const cleaned = await this.assertUniqueName(companyId, name, id);
    const updated = await this.repository.update(companyId, id, {name: cleaned});

    if (!updated) {
      throw new AppError(500, "Failed to update label", "UPDATE_FAILED");
    }

    return updated;
  }

  async deleteLabel(companyId: string, id: string): Promise<void> {
    const exists = await this.repository.exists(companyId, id);
    if (!exists) {
      throw new AppError(404, "Label not found", "LABEL_NOT_FOUND");
    }

    // Use transaction to delete label and remove from all images
    const deleted = await this.repository.deleteWithTransaction(companyId, id);

    if (!deleted) {
      throw new AppError(500, "Failed to delete label", "DELETE_FAILED");
    }

    logger.info("Label deleted successfully", {id, companyId});
  }
}
