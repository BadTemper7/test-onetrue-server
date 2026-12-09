"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.completeGateIn = exports.listGateInReadyPreAdvices = exports.rejectPreAdvice = exports.confirmPreAdvice = exports.listAdminPreAdvices = exports.listClientPreAdvices = exports.createClientPreAdvice = void 0;
const PreAdvice_js_1 = __importDefault(require("../models/PreAdvice.js"));
const GateInRecord_js_1 = __importDefault(require("../models/GateInRecord.js"));
const InventoryContainer_js_1 = __importDefault(require("../models/InventoryContainer.js"));
const YardArea_js_1 = __importDefault(require("../models/YardArea.js"));
const YardBlock_js_1 = __importDefault(require("../models/YardBlock.js"));
const localFileStorage_js_1 = require("../utils/localFileStorage.js");
const socket_js_1 = require("../socket/socket.js");
const bookingNumber_js_1 = require("../utils/bookingNumber.js");
const notificationService_js_1 = require("../utils/notificationService.js");
const documentLabels = {
    deliveryOrder: "Delivery Order",
    bookingConfirmation: "Booking Confirmation",
    packingList: "Packing List",
    customsClearance: "Customs Clearance",
    otherDocument: "Other Document",
};
const requiredDocumentFields = ["deliveryOrder"];
const { resolveApprovalYard, yardIdOf } = require("../services/yardScope.js");
const normalizeContainerNumber = (value = "") => {
    return String(value).toUpperCase().replace(/[^A-Z0-9]/g, "").trim();
};
const normalizeRateType = (value) => String(value || "").trim().toLowerCase() === "international" ? "international" : "local";
const toNumber = (value, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};
const getTeuFactor = (size) => {
    if (Number(size) === 40)
        return 2;
    return 1;
};
const toPositive = (value, fallback = 1) => Math.max(toNumber(value, fallback), 1);
const calculateAreaCapacityTeu = ({ lineCount = 1, rowCount = 1, tierCount = 1 }) => {
    const capacity = toPositive(lineCount, 1) * toPositive(rowCount, 1) * toPositive(tierCount, 1);
    return Math.max(Math.round(capacity * 100) / 100, 1);
};
const getYardCapacityUsage = (containerSize, yardContainerSize = 20) => {
    const size = Number(containerSize) || 20;
    const yardSize = Number(yardContainerSize) || 20;
    if (yardSize === 20) {
        if (size === 40) return 2;
        return 1;
    }
    if (size === 20) return 0.5;
    return 1;
};
const ensureAreaLocationBlock = async (area) => {
    const existingBlock = await YardBlock_js_1.default.findOne({ area: area._id }).sort({ code: 1, name: 1 });
    if (existingBlock)
        return existingBlock;
    const lineCount = toPositive(area.lineCount, 1);
    const rowCount = toPositive(area.rowCount, 1);
    const tierCount = toPositive(area.tierCount, 1);
    const containerSize = [20, 40].includes(Number(area.containerSize)) ? Number(area.containerSize) : 20;
    const capacityTeu = area.capacityTeu || calculateAreaCapacityTeu({ lineCount, rowCount, tierCount, containerSize });
    return YardBlock_js_1.default.create({
        area: area._id,
        name: area.name,
        code: area.code,
        blockType: "standard",
        bayCount: lineCount,
        rowCount,
        tierCount,
        containerSize,
        teuSlots: Math.max(Number(capacityTeu) || 1, 1),
        occupiedSlots: 0,
        status: area.status === "active" ? "active" : area.status === "maintenance" ? "maintenance" : "inactive",
        notes: "Internal location record created from the yard area for bay, row, and tier tracking.",
    });
};
const buildSequenceNumber = async (prefix, Model, fieldName) => {
    const today = new Date();
    const yyyy = today.getFullYear();
    const mm = String(today.getMonth() + 1).padStart(2, "0");
    const dd = String(today.getDate()).padStart(2, "0");
    const dateCode = `${yyyy}${mm}${dd}`;
    const count = await Model.countDocuments({ createdAt: { $gte: new Date(`${yyyy}-${mm}-${dd}T00:00:00.000Z`) } });
    const seq = String(count + 1).padStart(5, "0");
    const value = `${prefix}-${dateCode}-${seq}`;
    const exists = await Model.findOne({ [fieldName]: value });
    if (!exists)
        return value;
    return `${value}-${Date.now().toString().slice(-4)}`;
};
const recalculateBlockOccupancy = async (blockId) => {
    if (!blockId)
        return;
    const [block, containers] = await Promise.all([
        YardBlock_js_1.default.findById(blockId).select("containerSize"),
        InventoryContainer_js_1.default.find({ block: blockId, status: { $ne: "released" } }).select("containerSize"),
    ]);
    if (!block)
        return;
    const occupiedSlots = containers.reduce((total, container) => total + getYardCapacityUsage(container.containerSize, block.containerSize), 0);
    await YardBlock_js_1.default.findByIdAndUpdate(blockId, {
        occupiedSlots: Math.round(occupiedSlots * 100) / 100,
    });
};
const uploadPreAdviceDocuments = async ({ files, containerNumber, clientId }) => {
    const uploadedDocs = [];
    const safeContainer = normalizeContainerNumber(containerNumber) || `container-${Date.now()}`;
    for (const fieldName of Object.keys(documentLabels)) {
        const file = files?.[fieldName]?.[0];
        if (!file)
            continue;
        const result = await (0, localFileStorage_js_1.saveUploadedFile)({
            file,
            clientId,
            category: `pre-advice-${safeContainer}`,
            prefix: fieldName,
        });
        uploadedDocs.push({
            type: fieldName,
            label: documentLabels[fieldName],
            fileName: file.originalname,
            url: result.url,
            secureUrl: result.secureUrl,
            publicId: result.publicId,
            resourceType: result.resourceType || "local",
            mimeType: file.mimetype,
            sizeBytes: file.size,
            uploadedAt: new Date(),
        });
    }
    return uploadedDocs;
};
const safePreAdvice = (preAdvice) => {
    const doc = preAdvice.toObject ? preAdvice.toObject() : preAdvice;
    const client = doc.client || {};
    const plannedArea = doc.plannedArea || null;
    const plannedBlock = doc.plannedBlock || null;
    return {
        id: String(doc._id),
        yardId: yardIdOf(doc.yard), yardName: doc.yard?.name || "",
        preAdviceNumber: doc.preAdviceNumber,
        client: client?._id ? String(client._id) : String(doc.client),
        clientName: client.companyName || client.name || "",
        clientEmail: client.email || "",
        containerNumber: doc.containerNumber,
        containerSize: doc.containerSize,
        containerType: doc.containerType,
        containerStatus: doc.containerStatus,
        containerLoadStatus: doc.containerStatus,
        rateType: normalizeRateType(doc.rateType || client.companyMarket),
        shippingLine: doc.shippingLine,
        bookingNumber: doc.bookingNumber || "",
        blNumber: doc.blNumber || "",
        vesselVoyage: doc.vesselVoyage || "",
        cargoDescription: doc.cargoDescription || "",
        dangerousGoodsClassification: doc.dangerousGoodsClassification || "",
        weight: Number(doc.weight) || 0,
        arrivalDate: doc.arrivalDate,
        documents: doc.documents || [],
        status: doc.status,
        rejectionReason: doc.rejectionReason || "",
        submittedAt: doc.submittedAt,
        confirmedAt: doc.confirmedAt,
        rejectedAt: doc.rejectedAt,
        gateAppointmentAt: doc.gateAppointmentAt,
        qrCodeValue: doc.qrCodeValue || "",
        plannedArea: plannedArea?._id ? String(plannedArea._id) : doc.plannedArea ? String(doc.plannedArea) : "",
        plannedAreaName: plannedArea?.name || "",
        plannedAreaCode: plannedArea?.code || "",
        plannedBlock: plannedBlock?._id ? String(plannedBlock._id) : doc.plannedBlock ? String(doc.plannedBlock) : "",
        plannedBlockName: plannedBlock?.name || "",
        plannedBlockCode: plannedBlock?.code || "",
        plannedBay: Number(doc.plannedBay) || 1,
        plannedRow: Number(doc.plannedRow) || 1,
        plannedTier: Number(doc.plannedTier) || 1,
        plannedSlotNumber: doc.plannedSlotNumber || "",
        plannedAt: doc.plannedAt,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
    };
};
const populatePreAdvice = (query) => {
    return query
         .populate("client", "name email companyName companyMarket")
        .populate("yard", "name code")
        .populate("plannedArea", "name code")
        .populate("plannedBlock", "name code");
};
const validateYardPlan = async ({ areaId, blockId, bay, row, tier, containerSize, preAdviceId, yard, requestedYardId }) => {
    if (!areaId) {
        const error = new Error("Select yard area before confirming the pre-advice.");
        error.statusCode = 400;
        throw error;
    }
    const area = await YardArea_js_1.default.findById(areaId);
    if (!area) {
        const error = new Error("Selected yard area was not found.");
        error.statusCode = 404;
        throw error;
    }
    const assignmentYard = await resolveApprovalYard({ requestedYardId, areaYard: area.yard, lockedYard: yard });
    if (area.status !== "active") {
        const error = new Error("Only active yard areas can be selected for pre-advice approval.");
        error.statusCode = 400;
        throw error;
    }
    const block = blockId ? await YardBlock_js_1.default.findById(blockId) : await ensureAreaLocationBlock(area);
    if (!block || String(block.area) !== String(area._id)) {
        const error = new Error("Selected yard area location was not found.");
        error.statusCode = 404;
        throw error;
    }
    if (block.status !== "active") {
        const error = new Error("Only active yard areas can be selected for pre-advice approval.");
        error.statusCode = 400;
        throw error;
    }
    const nextBay = Math.max(toNumber(bay, 1), 1);
    const nextRow = Math.max(toNumber(row, 1), 1);
    const nextTier = Math.max(toNumber(tier, 1), 1);
    if (nextBay > block.bayCount || nextRow > block.rowCount || nextTier > block.tierCount) {
        const error = new Error(`Location is outside yard area limits. Max bay ${block.bayCount}, row ${block.rowCount}, tier ${block.tierCount}.`);
        error.statusCode = 400;
        throw error;
    }
    const occupiedSlot = await InventoryContainer_js_1.default.findOne({
        block: block._id,
        bay: nextBay,
        row: nextRow,
        tier: nextTier,
        status: { $ne: "released" },
    });
    if (occupiedSlot) {
        const error = new Error("That bay, row, and tier is already occupied in inventory.");
        error.statusCode = 409;
        throw error;
    }
    const reservedSlot = await PreAdvice_js_1.default.findOne({
        _id: { $ne: preAdviceId },
        plannedBlock: block._id,
        plannedBay: nextBay,
        plannedRow: nextRow,
        plannedTier: nextTier,
        status: "confirmed",
    });
    if (reservedSlot) {
        const error = new Error("That bay, row, and tier is already reserved by another confirmed pre-advice.");
        error.statusCode = 409;
        throw error;
    }
    const usedCapacity = Number(block.occupiedSlots) || 0;
    const containerCapacity = getYardCapacityUsage(containerSize, block.containerSize);
    if (usedCapacity + containerCapacity > Number(block.teuSlots)) {
        const capacityUnit = Number(block.containerSize) === 20 ? "TEU" : "FEU";
        const error = new Error(`Selected yard area does not have enough available ${capacityUnit} capacity.`);
        error.statusCode = 400;
        throw error;
    }
    const slotNumber = `${block.code}-B${nextBay}-R${nextRow}-T${nextTier}`;
    return {
        yard: assignmentYard,
        area,
        block,
        bay: nextBay,
        row: nextRow,
        tier: nextTier,
        slotNumber,
    };
};
const handleValidationError = (error, res) => {
    if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    throw error;
};
const createClientPreAdvice = async (req, res) => {
    const { containerNumber, containerSize, containerType, containerStatus, rateType, shippingLine, blNumber, vesselVoyage, cargoDescription, dangerousGoodsClassification, weight, arrivalDate, } = req.body;
    const requiredFields = [containerNumber, containerSize, containerType, containerStatus, shippingLine, arrivalDate];
    if (requiredFields.some((value) => !String(value || "").trim())) {
        return res.status(400).json({ success: false, message: "Please complete all required pre-advice fields." });
    }
    if (![20, 40].includes(Number(containerSize))) {
        return res.status(400).json({ success: false, message: "Container size must be 20ft or 40ft." });
    }
    const normalizedContainer = normalizeContainerNumber(containerNumber);
    const missingDocuments = requiredDocumentFields.filter((fieldName) => !req.files?.[fieldName]?.[0]);
    if (missingDocuments.length) {
        return res.status(400).json({
            success: false,
            message: `Missing required documents: ${missingDocuments.map((field) => documentLabels[field]).join(", ")}.`,
        });
    }
    const activeDuplicate = await PreAdvice_js_1.default.findOne({
        containerNumber: normalizedContainer,
        status: { $nin: ["rejected", "cancelled"] },
    });
    if (activeDuplicate) {
        return res.status(409).json({ success: false, message: "This container already has an active pre-advice." });
    }
    const inInventory = await InventoryContainer_js_1.default.findOne({
        containerNumber: normalizedContainer,
        status: { $ne: "released" },
    });
    if (inInventory) {
        return res.status(409).json({ success: false, message: "This container is already in active inventory." });
    }
    const documents = await uploadPreAdviceDocuments({
        files: req.files,
        containerNumber: normalizedContainer,
        clientId: req.user._id,
    });
    const preAdviceNumber = await buildSequenceNumber("PA", PreAdvice_js_1.default, "preAdviceNumber");
    const qrCodeValue = `OTLI:${preAdviceNumber}:${normalizedContainer}`;
    const preAdvice = await PreAdvice_js_1.default.create({
        yard: null,
        client: req.user._id,
        preAdviceNumber,
        containerNumber: normalizedContainer,
        containerSize: Number(containerSize),
        containerType,
        containerStatus,
        rateType: normalizeRateType(rateType || req.user.companyMarket),
        shippingLine,
        blNumber: blNumber || "",
        vesselVoyage: vesselVoyage || "",
        cargoDescription: cargoDescription || "",
        dangerousGoodsClassification: dangerousGoodsClassification || "",
        weight: Number(weight) || 0,
        arrivalDate,
        documents,
        status: "pending_admin_confirmation",
        submittedAt: new Date(),
        qrCodeValue,
    });
    await preAdvice.populate("client", "name email companyName");
    const payload = safePreAdvice(preAdvice);
    (0, socket_js_1.emitToAdmins)("preAdvice:submitted", payload);
    return res.status(201).json({ success: true, message: "Pre-advice submitted for admin confirmation.", preAdvice: payload });
};
exports.createClientPreAdvice = createClientPreAdvice;
const listClientPreAdvices = async (req, res) => {
    const preAdvices = await populatePreAdvice(PreAdvice_js_1.default.find({ client: req.user._id })).sort({ createdAt: -1 }).limit(300).lean();
    return res.json({ success: true, preAdvices: preAdvices.map(safePreAdvice) });
};
exports.listClientPreAdvices = listClientPreAdvices;
const listAdminPreAdvices = async (req, res) => {
    const status = req.query.status;
    const query = status && status !== "all" ? { status } : {};
    const preAdvices = await populatePreAdvice(PreAdvice_js_1.default.find(query)).sort({ createdAt: -1 }).limit(200).lean();
    return res.json({ success: true, preAdvices: preAdvices.map(safePreAdvice) });
};
exports.listAdminPreAdvices = listAdminPreAdvices;
const confirmPreAdvice = async (req, res) => {
    const preAdvice = await populatePreAdvice(PreAdvice_js_1.default.findById(req.params.id));
    if (!preAdvice) {
        return res.status(404).json({ success: false, message: "Pre-advice not found." });
    }
    if (!["submitted", "pending_admin_confirmation", "rejected", "confirmed"].includes(preAdvice.status)) {
        return res.status(400).json({ success: false, message: `Pre-advice cannot be confirmed from ${preAdvice.status} status.` });
    }
    if (preAdvice.status === "confirmed" && !yardIdOf(preAdvice.yard)) return res.status(409).json({ success: false, message: "Existing confirmed pre-advice has no yard. Complete the yard migration first." });
    let plan;
    try {
        plan = await validateYardPlan({
            areaId: req.body.areaId,
            blockId: req.body.blockId,
            bay: req.body.bay,
            row: req.body.row,
            tier: req.body.tier,
            containerSize: preAdvice.containerSize,
            preAdviceId: preAdvice._id,
            yard: preAdvice.status === "confirmed" ? preAdvice.yard : null,
            requestedYardId: req.body.yardId,
        });
    }
    catch (error) {
        return handleValidationError(error, res);
    }
    if (!preAdvice.bookingNumber) {
        preAdvice.bookingNumber = await (0, bookingNumber_js_1.buildBookingNumber)();
    }
    preAdvice.status = "confirmed";
    preAdvice.rejectionReason = "";
    preAdvice.confirmedAt = new Date();
    preAdvice.rejectedAt = null;
    preAdvice.reviewedBy = req.user._id;
    preAdvice.yard = plan.yard._id;
    preAdvice.plannedArea = plan.area._id;
    preAdvice.plannedBlock = plan.block._id;
    preAdvice.plannedBay = plan.bay;
    preAdvice.plannedRow = plan.row;
    preAdvice.plannedTier = plan.tier;
    preAdvice.plannedSlotNumber = plan.slotNumber;
    preAdvice.plannedAt = new Date();
    preAdvice.plannedBy = req.user._id;
    if (req.body.gateAppointmentAt) {
        preAdvice.gateAppointmentAt = req.body.gateAppointmentAt;
    }
    await preAdvice.save();
    await preAdvice.populate("client", "name email companyName");
    await preAdvice.populate("yard", "name code address");
    await preAdvice.populate("plannedArea", "name code");
    await preAdvice.populate("plannedBlock", "name code");
    const payload = safePreAdvice(preAdvice);
    (0, socket_js_1.emitToAdmins)("preAdvice:confirmed", payload);
    (0, socket_js_1.emitToUser)(preAdvice.client?._id || preAdvice.client, "preAdvice:confirmed", payload);
    await (0, notificationService_js_1.createClientNotification)({
        recipient: preAdvice.client?._id || preAdvice.client,
        type: "pre_advice_confirmed",
        title: "Pre-advice confirmed",
        message: "Your pre-advice was confirmed and a yard location was assigned. The container can now proceed to Gate-In.",
        bookingReference: preAdvice.bookingNumber || "",
        containerNumber: preAdvice.containerNumber || "",
        actionPath: "/booking-history",
    });
    return res.json({
        success: true,
        message: "Pre-advice confirmed with yard location. Container can now proceed to Gate-In.",
        preAdvice: payload,
    });
};
exports.confirmPreAdvice = confirmPreAdvice;
const rejectPreAdvice = async (req, res) => {
    const { rejectionReason } = req.body;
    const preAdvice = await populatePreAdvice(PreAdvice_js_1.default.findById(req.params.id));
    if (!preAdvice) {
        return res.status(404).json({ success: false, message: "Pre-advice not found." });
    }
    if (!String(rejectionReason || "").trim()) {
        return res.status(400).json({ success: false, message: "Rejection reason is required." });
    }
    if (["used_for_gate_in"].includes(preAdvice.status)) {
        return res.status(400).json({ success: false, message: "Pre-advice already used for Gate-In." });
    }
    preAdvice.status = "rejected";
    preAdvice.rejectionReason = rejectionReason;
    preAdvice.rejectedAt = new Date();
    preAdvice.confirmedAt = null;
    preAdvice.reviewedBy = req.user._id;
    preAdvice.plannedArea = null;
    preAdvice.plannedBlock = null;
    preAdvice.plannedBay = 1;
    preAdvice.plannedRow = 1;
    preAdvice.plannedTier = 1;
    preAdvice.plannedSlotNumber = "";
    preAdvice.plannedAt = null;
    preAdvice.plannedBy = null;
    await preAdvice.save();
    const payload = safePreAdvice(preAdvice);
    (0, socket_js_1.emitToAdmins)("preAdvice:rejected", payload);
    (0, socket_js_1.emitToUser)(preAdvice.client?._id || preAdvice.client, "preAdvice:rejected", payload);
    await (0, notificationService_js_1.createClientNotification)({
        recipient: preAdvice.client?._id || preAdvice.client,
        type: "pre_advice_rejected",
        title: "Pre-advice rejected",
        message: preAdvice.rejectionReason || "Your pre-advice requires correction before it can proceed.",
        bookingReference: preAdvice.bookingNumber || "",
        containerNumber: preAdvice.containerNumber || "",
        actionPath: "/booking-history",
    });
    return res.json({ success: true, message: "Pre-advice rejected.", preAdvice: payload });
};
exports.rejectPreAdvice = rejectPreAdvice;
const listGateInReadyPreAdvices = async (req, res) => {
    const preAdvices = await populatePreAdvice(PreAdvice_js_1.default.find({ status: "confirmed" })).sort({ confirmedAt: -1, createdAt: -1 }).limit(300).lean();
    return res.json({ success: true, preAdvices: preAdvices.map(safePreAdvice) });
};
exports.listGateInReadyPreAdvices = listGateInReadyPreAdvices;
const safeGateIn = (record) => {
    const doc = record.toObject ? record.toObject() : record;
    return {
        id: String(doc._id),
        preAdvice: doc.preAdvice?._id ? String(doc.preAdvice._id) : String(doc.preAdvice),
        gateInNumber: doc.gateInNumber,
        client: doc.client?._id ? String(doc.client._id) : String(doc.client),
        clientName: doc.client?.companyName || doc.client?.name || "",
        containerNumber: doc.containerNumber,
        actualContainerNumber: doc.actualContainerNumber,
        containerCondition: doc.containerCondition,
        sealNumber: doc.sealNumber || "",
        truckPlateNumber: doc.truckPlateNumber,
        driverName: doc.driverName,
        driverLicenseNumber: doc.driverLicenseNumber || "",
        damageRemarks: doc.damageRemarks || "",
        inspectionRemarks: doc.inspectionRemarks || "",
        status: doc.status,
        completedAt: doc.completedAt,
    };
};
const completeGateIn = async (req, res) => {
    const { actualContainerNumber, containerCondition, sealNumber, truckPlateNumber, driverName, driverLicenseNumber, damageRemarks, inspectionRemarks, } = req.body;
    const preAdvice = await populatePreAdvice(PreAdvice_js_1.default.findById(req.params.preAdviceId));
    if (!preAdvice) {
        return res.status(404).json({ success: false, message: "Pre-advice not found." });
    }
    if (preAdvice.status !== "confirmed") {
        return res.status(400).json({ success: false, message: "Only confirmed pre-advice can be used for Gate-In." });
    }
    if (!preAdvice.plannedArea || !preAdvice.plannedBlock) {
        return res.status(400).json({ success: false, message: "This pre-advice has no approved yard location. Confirm it with area and block first." });
    }
    const normalizedActual = normalizeContainerNumber(actualContainerNumber || preAdvice.containerNumber);
    if (normalizedActual !== preAdvice.containerNumber) {
        return res.status(400).json({ success: false, message: "Actual container number must match the confirmed pre-advice." });
    }
    if (!truckPlateNumber || !driverName) {
        return res.status(400).json({ success: false, message: "Truck plate number and driver name are required." });
    }
    const existingGateIn = await GateInRecord_js_1.default.findOne({ preAdvice: preAdvice._id });
    if (existingGateIn) {
        return res.status(409).json({ success: false, message: "This pre-advice already has a Gate-In record." });
    }
    const gateInNumber = await buildSequenceNumber("GI", GateInRecord_js_1.default, "gateInNumber");
    const gateIn = await GateInRecord_js_1.default.create({
        yard: yardIdOf(preAdvice.yard),
        preAdvice: preAdvice._id,
        client: preAdvice.client?._id || preAdvice.client,
        gateInNumber,
        containerNumber: preAdvice.containerNumber,
        actualContainerNumber: normalizedActual,
        containerCondition: containerCondition || "Good",
        sealNumber: sealNumber || "",
        truckPlateNumber,
        driverName,
        driverLicenseNumber: driverLicenseNumber || "",
        damageRemarks: damageRemarks || "",
        inspectionRemarks: inspectionRemarks || "",
        status: "completed",
        completedAt: new Date(),
        encodedBy: req.user._id,
    });
    const inventoryContainer = await InventoryContainer_js_1.default.create({
        yard: yardIdOf(preAdvice.yard),
        preAdvice: preAdvice._id,
        gateIn: gateIn._id,
        client: preAdvice.client?._id || preAdvice.client,
        containerNumber: preAdvice.containerNumber,
        containerSize: preAdvice.containerSize,
        containerType: preAdvice.containerType,
        containerStatus: preAdvice.containerStatus,
        rateType: normalizeRateType(preAdvice.rateType || preAdvice.client?.companyMarket),
        shippingLine: preAdvice.shippingLine,
        bookingNumber: preAdvice.bookingNumber,
        blNumber: preAdvice.blNumber,
        customerName: preAdvice.client?.companyName || preAdvice.client?.name || "",
        status: "in_yard",
        area: preAdvice.plannedArea?._id || preAdvice.plannedArea,
        block: preAdvice.plannedBlock?._id || preAdvice.plannedBlock,
        bay: preAdvice.plannedBay || 1,
        row: preAdvice.plannedRow || 1,
        tier: preAdvice.plannedTier || 1,
        slotNumber: preAdvice.plannedSlotNumber || "",
        storageStartDate: new Date(),
        containerCondition: containerCondition || "Good",
        truckPlateNumber,
        driverName,
        damageRemarks: damageRemarks || "",
        assignedAt: new Date(),
        assignedBy: preAdvice.plannedBy || req.user._id,
    });
    preAdvice.status = "used_for_gate_in";
    await preAdvice.save();
    await recalculateBlockOccupancy(preAdvice.plannedBlock?._id || preAdvice.plannedBlock);
    await gateIn.populate("client", "name email companyName");
    await inventoryContainer.populate("area", "name code");
    await inventoryContainer.populate("block", "name code");
    const gateInPayload = safeGateIn(gateIn);
    const inventoryPayload = {
        id: String(inventoryContainer._id),
        containerNumber: inventoryContainer.containerNumber,
        status: inventoryContainer.status,
        area: inventoryContainer.area?._id ? String(inventoryContainer.area._id) : String(inventoryContainer.area),
        areaName: inventoryContainer.area?.name || "",
        block: inventoryContainer.block?._id ? String(inventoryContainer.block._id) : String(inventoryContainer.block),
        blockName: inventoryContainer.block?.name || "",
        blockCode: inventoryContainer.block?.code || "",
        bay: inventoryContainer.bay,
        row: inventoryContainer.row,
        tier: inventoryContainer.tier,
        slotNumber: inventoryContainer.slotNumber,
    };
    (0, socket_js_1.emitToAdmins)("gateIn:completed", gateInPayload);
    (0, socket_js_1.emitToAdmins)("inventory:container_created", inventoryPayload);
    (0, socket_js_1.emitToUser)(preAdvice.client?._id || preAdvice.client, "gateIn:completed", gateInPayload);
    await (0, notificationService_js_1.createClientNotification)({
        recipient: preAdvice.client?._id || preAdvice.client,
        type: "gate_in_completed",
        title: "Gate-In completed",
        message: "Your container passed Gate-In and was placed in its approved yard location.",
        bookingReference: preAdvice.bookingNumber || "",
        containerNumber: preAdvice.containerNumber || "",
        actionPath: "/booking-history",
    });
    return res.status(201).json({
        success: true,
        message: "Gate-In completed. Container was automatically placed in the approved yard location.",
        gateIn: gateInPayload,
        inventoryContainer: inventoryPayload,
    });
};
exports.completeGateIn = completeGateIn;
