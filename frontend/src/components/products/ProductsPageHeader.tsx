import React from 'react';
import { FileText, Plus, Tag } from 'lucide-react';
import { clsx } from 'clsx';
import { Button, PageHeader } from '../UI';

interface ProductsPageHeaderProps {
  isAdmin: boolean;
  selectedWarehouseId: string;
  filteredProductsCount: number;
  onAddProduct: () => void;
  onExportStockReport: () => void;
  onExportPriceList: () => void;
  isExportingStockReport?: boolean;
  isPriceListOpen?: boolean;
}

export default function ProductsPageHeader({
  isAdmin,
  selectedWarehouseId,
  filteredProductsCount,
  onAddProduct,
  onExportStockReport,
  onExportPriceList,
  isExportingStockReport = false,
  isPriceListOpen = false,
}: ProductsPageHeaderProps) {
  return (
    <PageHeader
      title="Товары"
      description="Управление ассортиментом, ценами и остатками."
      hideTitleOnMobile
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            icon={<FileText size={15} />}
            onClick={onExportStockReport}
            disabled={!filteredProductsCount}
            isLoading={isExportingStockReport}
            aria-busy={isExportingStockReport}
            className={clsx('active:scale-[0.97]', isExportingStockReport && 'ring-2 ring-slate-300')}
          >
            {isExportingStockReport ? 'Скачивание…' : 'Скачать остаток'}
          </Button>

          <Button
            variant="secondary"
            size="sm"
            icon={<Tag size={15} />}
            onClick={onExportPriceList}
            disabled={!filteredProductsCount}
            aria-pressed={isPriceListOpen}
            className={clsx('active:scale-[0.97]', isPriceListOpen && 'ring-2 ring-slate-300')}
          >
            Скачать прайс
          </Button>

          {isAdmin && (
            <Button
              variant="primary"
              size="sm"
              icon={<Plus size={16} />}
              onClick={onAddProduct}
              disabled={!selectedWarehouseId}
            >
              Добавить товар
            </Button>
          )}
        </>
      }
    />
  );
}
